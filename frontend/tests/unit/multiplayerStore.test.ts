// MP block C — multiplayerStore: the WS client state machine (room, match, shadows, reconnect,
// token hygiene) tested against a fake WebSocket and the real protocol messages.
import { setActivePinia, createPinia } from 'pinia'
import {
  ServerMsgType, ClientMsgType, MpErrorCode, RoomSnapshot, CommandType, GAME_CONFIG,
} from '@neon-tetris/shared'
import { useMultiplayerStore } from '../../src/stores/multiplayerStore'

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  static OPEN = 1
  static CONNECTING = 0
  static CLOSED = 2

  readyState = FakeWebSocket.CONNECTING
  sent: any[] = []
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(public url: string) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }
  close(): void {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  }
  simulateOpen(): void {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }
  feed(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
  lastSent(): any {
    return this.sent[this.sent.length - 1]
  }
}

const ws = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1]

function roomSnapshot(over: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    code: 'AB12',
    phase: 'lobby',
    maxPlayers: 2,
    players: [
      { id: 'p1', name: 'Host', host: true, ready: false, connected: true, playerIndex: 0 },
      { id: 'p2', name: 'Guest', host: false, ready: false, connected: true, playerIndex: 1 },
    ],
    chat: [],
    name: 'Комната AB12',
    league: 'heads_up',
    targeting: 'top',
    locked: false,
    canForceStart: false,
    ...over,
  }
}

function setupStore() {
  setActivePinia(createPinia())
  FakeWebSocket.instances = []
  localStorage.clear()
  sessionStorage.clear()
  const store = useMultiplayerStore()
  store.ensureConnected()
  ws().simulateOpen()
  return store
}

const RealWebSocket = globalThis.WebSocket

beforeEach(() => {
  // @ts-expect-error test double replaces the browser class the store constructs
  globalThis.WebSocket = FakeWebSocket
})
afterEach(() => {
  globalThis.WebSocket = RealWebSocket
})

describe('connection and room join', () => {
  test('createRoom sends the wire message after the socket opens', () => {
    const store = setupStore()
    store.createRoom('Хост')
    const msg = ws().lastSent()
    expect(msg.type).toBe(ClientMsgType.CreateRoom)
    expect(msg.payload.name).toBe('Хост')
    expect(msg.payload.client).toEqual({ app: 'dev' })
    // Block E: the persistent anonymous profile id rides along with create/join (and is stored).
    expect(msg.payload.profileId).toMatch(/^[0-9a-f-]{36}$/)
    expect(localStorage.getItem('neon-tetris.profileId')).toBe(msg.payload.profileId)
    expect(store.connected).toBe(true)
  })

  test('createRoom carries the modal options (name, league, targeting, password)', () => {
    const store = setupStore()
    store.createRoom('Хост', { roomName: 'Вечерняя битва', league: 'shortlist', targeting: 'all', password: '1234' })
    expect(ws().lastSent().payload).toMatchObject({
      roomName: 'Вечерняя битва',
      league: 'shortlist',
      targeting: 'all',
      password: '1234',
    })
  })

  test('joinRoom carries the code, the optional password and the profile id', () => {
    const store = setupStore()
    store.joinRoom('ab-12', 'Гость', '4321')
    expect(ws().lastSent()).toEqual({
      type: ClientMsgType.JoinRoom,
      payload: expect.objectContaining({ code: 'AB12', name: 'Гость', password: '4321' }),
    })
    expect(ws().lastSent().payload.profileId).toMatch(/^[0-9a-f-]{36}$/)
  })

  test('room_created binds room, myId and persists the rejoin token', () => {
    const store = setupStore()
    ws().feed({
      type: ServerMsgType.RoomCreated,
      payload: { room: roomSnapshot(), token: 'tok-1', playerId: 'p1' },
    })
    expect(store.room?.code).toBe('AB12')
    expect(store.me?.name).toBe('Host')
    expect(JSON.parse(sessionStorage.getItem('nt_mp_rejoin')!).token).toBe('tok-1')
  })

  test('chat arrives from the server into the room feed', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
    ws().feed({ type: ServerMsgType.ChatMessage, payload: { playerId: 'p2', name: 'Guest', text: 'uu', ts: 1 } })
    expect(store.room?.chat).toHaveLength(1)
  })

  test('bad_token clears the stored credential (a fresh join is then possible)', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 'tok-1', playerId: 'p1' } })
    ws().feed({ type: ServerMsgType.Error, payload: { code: MpErrorCode.BadToken, message: 'nope' } })
    expect(store.lastError?.code).toBe(MpErrorCode.BadToken)
    expect(sessionStorage.getItem('nt_mp_rejoin')).toBeNull()
  })

  test('leaveRoom resets local room state and drops the token', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 'tok', playerId: 'p1' } })
    store.leaveRoom()
    expect(ws().lastSent().type).toBe(ClientMsgType.LeaveRoom)
    expect(store.room).toBeNull()
    expect(store.me).toBeNull()
    expect(sessionStorage.getItem('nt_mp_rejoin')).toBeNull()
  })
})

describe('lobby list (block E)', () => {
  const RealFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = RealFetch
    jest.restoreAllMocks()
  })

  test('loadRooms fills the list from GET /api/mp/rooms', async () => {
    const store = setupStore()
    const rooms = [{ code: 'AB12', name: 'Битва', league: 'heads_up', targeting: 'top', locked: false, players: 1, maxPlayers: 2, phase: 'lobby', hostName: 'Host' }]
    // @ts-expect-error test double
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ rooms }) }))
    await store.loadRooms()
    expect(store.roomList).toEqual(rooms)
    expect(store.lobbyError).toBeNull()
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/mp/rooms')
  })

  test('loadRooms filters by league on the wire', async () => {
    const store = setupStore()
    // @ts-expect-error test double
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ rooms: [] }) }))
    await store.loadRooms('shortlist')
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/mp/rooms?league=shortlist')
  })

  test('a failed fetch keeps the last list, states the error and warns (never console.error)', async () => {
    const store = setupStore()
    // @ts-expect-error test double
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ rooms: [{ code: 'AB12' }] }) }))
    await store.loadRooms()
    expect(store.roomList).toHaveLength(1)
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    // @ts-expect-error test double
    globalThis.fetch = jest.fn(async () => { throw new Error('offline') })
    await store.loadRooms()
    expect(store.roomList).toHaveLength(1) // the last known list stays on screen
    expect(store.lobbyError).toBe('offline')
    expect(warn).toHaveBeenCalled()
  })

  test('startLobbyPolling loads at once and repeats; stopLobbyPolling halts it', async () => {
    jest.useFakeTimers()
    const store = setupStore()
    const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ rooms: [] }) }))
    // @ts-expect-error test double
    globalThis.fetch = fetchMock
    store.startLobbyPolling('heads_up', 3000)
    await Promise.resolve() // let the immediate load settle
    expect(fetchMock).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(3000)
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    store.stopLobbyPolling()
    jest.advanceTimersByTime(9000)
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    jest.useRealTimers()
  })
})

describe('own profile (block E5)', () => {
  const RealFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = RealFetch
    jest.restoreAllMocks()
  })

  test('fetchProfile fills myProfile from GET /api/mp/profile', async () => {
    const store = setupStore()
    const profile = {
      profileId: 'pid-1', name: 'Alice', mmr: 1024, rd: 340, sigma: 0.06, peakMmr: 1024,
      exp: 100, level: 1, tier: 'silver_1', gamesPlayed: 1, wins: 1, totalLinesCleared: 5,
      lastMatchAt: '2026-01-01T00:00:00.000Z',
    }
    // @ts-expect-error test double
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ profile }) }))
    await store.fetchProfile()
    expect(store.myProfile).toEqual(profile)
    const url = (globalThis.fetch as jest.Mock).mock.calls[0][0] as string
    expect(url).toMatch(/^\/api\/mp\/profile\?profileId=/)
  })

  test('an unrated profile (null on the wire) leaves myProfile null', async () => {
    const store = setupStore()
    // @ts-expect-error test double
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ profile: null }) }))
    await store.fetchProfile()
    expect(store.myProfile).toBeNull()
  })

  test('a failed fetch warns and keeps the previous profile on screen', async () => {
    const store = setupStore()
    // @ts-expect-error test double
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ profile: { profileId: 'pid-1', mmr: 1100 } }) }))
    await store.fetchProfile()
    expect(store.myProfile?.mmr).toBe(1100)
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    // @ts-expect-error test double
    globalThis.fetch = jest.fn(async () => { throw new Error('offline') })
    await store.fetchProfile()
    expect(store.myProfile?.mmr).toBe(1100) // the last known profile stays
    expect(warn).toHaveBeenCalled()
  })
})

describe('reconnect behaviour', () => {
  test('the rejoin ticket is per tab; a legacy shared one is migrated once', () => {
    // Two tabs of the same profile used to share one localStorage ticket: every reconnect rotated
    // the server-side token and terminated the other tab's socket — the screens then showed a dead
    // seat and a chat that silently went nowhere. The ticket now lives in the tab.
    setActivePinia(createPinia())
    FakeWebSocket.instances = []
    localStorage.clear()
    sessionStorage.clear()
    localStorage.setItem('nt_mp_rejoin', JSON.stringify({ code: 'AB12', token: 'legacy-1' }))

    const store = useMultiplayerStore()
    store.ensureConnected()
    ws().simulateOpen()

    expect(ws().lastSent()).toEqual({ type: ClientMsgType.RejoinRoom, payload: { code: 'AB12', token: 'legacy-1', client: { app: 'dev' } } })
    expect(JSON.parse(sessionStorage.getItem('nt_mp_rejoin')!).token).toBe('legacy-1')
    expect(localStorage.getItem('nt_mp_rejoin')).toBeNull() // the shared copy is gone: no tab fight
  })

  test('a refused rejoin drops the stale room instead of showing a dead roster', () => {
    // The screenshot bug: after a takeover the seat looked disconnected and typed chat went
    // nowhere, because the screen kept rendering a room the socket was no longer part of.
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
    expect(store.room?.code).toBe('AB12')

    ws().feed({ type: ServerMsgType.Error, payload: { code: MpErrorCode.BadToken, message: 'Rejoin token is not valid for this room' } })

    expect(store.room).toBeNull()
    expect(store.lostRoomCode).toBe('AB12')
    expect(sessionStorage.getItem('nt_mp_rejoin')).toBeNull()
  })

  test('an unplanned close reconnects and rejoins with the stored token', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 'tok-9', playerId: 'p1' } })
      ws().close() // network drop (not intentional)
      expect(store.connected).toBe(false)
      jest.advanceTimersByTime(1000) // first backoff step
      expect(FakeWebSocket.instances).toHaveLength(2)
      ws().simulateOpen()
      expect(ws().lastSent()).toEqual({
        type: ClientMsgType.RejoinRoom,
        payload: { code: 'AB12', token: 'tok-9', client: { app: 'dev' } },
      })
      store.disconnect()
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('match lifecycle', () => {
  test('game_start starts the seeded engine at startTime and piece_lock goes out on locks', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      const startTime = Date.now() + 50
      ws().feed({ type: ServerMsgType.GameStart, payload: { seed: 42, startTime, playerIndex: 0, league: 'heads_up' } })
      expect(store.match?.seed).toBe(42) // the store must retain the match descriptor
      expect(store.mpGameState.isRunning).toBe(false) // countdown before startTime
      jest.advanceTimersByTime(60)
      expect(store.mpGameState.isRunning).toBe(true)
      expect(store.mpGameState.nextQueue.length).toBeGreaterThan(0) // the seeded bag dealt pieces
      // Ticks produce locks; a lock must produce a piece_lock wire message.
      for (let i = 0; i < 60; i++) store.mpTick(250) // gravity pushes a piece to the floor
      const locks = ws().sent.filter((m) => m.type === ClientMsgType.PieceLock)
      expect(locks.length).toBeGreaterThan(0)
      expect(locks[0].payload).toMatchObject({ pieceType: expect.any(String), globalStep: expect.any(Number) })
      // Серверный лог живёт и на следе фигуры, и на самочувствии клиента — оба едут в каждом отчёте.
      expect(locks[0].payload.trace).toMatchObject({
        spawn: { x: expect.any(Number), y: 0 },
        moves: expect.any(Number),
        rotations: expect.any(Array),
      })
      expect(locks[0].payload.diag).toMatchObject({ ring: expect.any(Number), resync: 0, clockOffsetMs: expect.any(Number) })
      // Зеркало хола и метка времени едут в каждом отчёте: сервер по ним видит, что учёт колоды у
      // обеих сторон одинаков и сколько кадр шёл в одну сторону.
      expect(locks[0].payload.held).toBeNull()
      expect(typeof locks[0].payload.sentAt).toBe('number')
      store.leaveRoom()
    } finally {
      jest.useRealTimers()
    }
  })

  test('holdExtra уезжает только когда слот хол был пуст — иначе сервер ждёт другую фигуру', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      ws().feed({ type: ServerMsgType.GameStart, payload: { seed: 4242, startTime: Date.now() + 20, playerIndex: 0, league: 'heads_up' } })
      jest.advanceTimersByTime(30)

      // Первый хол: слот был пуст → фигура угнана в хол, взят лишний забор из колоды. Серверное
      // зеркало обязано об этом узнать, иначе оно ждёт не ту фигуру и отклоняет законный ход.
      store.mpHandleCommand({ type: CommandType.HoldPiece })
      store.mpHandleCommand({ type: CommandType.HardDrop })
      // Второй хол: слот уже не пуст → это обмен, лишнего забора нет, флага быть не должно.
      store.mpHandleCommand({ type: CommandType.HoldPiece })
      store.mpHandleCommand({ type: CommandType.HardDrop })

      const locks = ws().sent.filter((m) => m.type === ClientMsgType.PieceLock)
      expect(locks.length).toBeGreaterThanOrEqual(2)
      expect(locks[0].payload.holdExtra).toBe(true)
      expect(locks[0].payload.held).not.toBeNull()
      expect(locks[1].payload.holdExtra).toBeUndefined()
      store.leaveRoom()
    } finally {
      jest.useRealTimers()
    }
  })

  test('relayed locks build the opponent shadow board (placement + line clear)', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
    const lock = (playerId: string, globalStep: number, x: number, y: number, linesCleared = 0) => ({
      type: ServerMsgType.PieceLockedRelay,
      payload: { playerId, lock: { globalStep, pieceType: 'O', x, y, rotation: 0, linesCleared, nextType: 'T' } },
    })

    // Two 2x2 O-pieces at y=18: both rows 18 and 19 carry exactly 4 filled cells.
    ws().feed(lock('p2', 1, 0, 18))
    ws().feed(lock('p2', 2, 4, 18))
    const shadow = store.shadows['p2']
    expect(shadow.locks).toBe(2)
    expect(shadow.nextType).toBe('T')
    expect(shadow.board[19].filter((v: number) => v !== 0)).toHaveLength(4)
    expect(shadow.board[18].filter((v: number) => v !== 0)).toHaveLength(4)

    // A full-width stack (five Os at y=17 fill rows 18+19 completely) is cleared on placement.
    for (let i = 0; i < 5; i++) ws().feed(lock('p3', 10 + i, i * 2, 17))
    expect(store.shadows['p3'].locks).toBe(5)
    expect(store.shadows['p3'].board[19].every((v: number) => v === 0)).toBe(true)

    // A relay for ourselves never creates a shadow entry.
    ws().feed(lock('p1', 20, 2, 18))
    expect(Object.keys(store.shadows).sort()).toEqual(['p2', 'p3'])
  })

  test('match_over stores the verdict and stops the local engine', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      ws().feed({ type: ServerMsgType.GameStart, payload: { seed: 7, startTime: Date.now(), playerIndex: 0, league: 'heads_up' } })
      jest.advanceTimersByTime(1)
      expect(store.mpGameState.isRunning).toBe(true)
      ws().feed({
        type: ServerMsgType.MatchOver,
        payload: { reason: 'surrender', winnerId: 'p1', results: [{ playerId: 'p1', name: 'Host', placement: 1, score: 0, lines: 0 }] },
      })
      expect(store.matchOverInfo?.reason).toBe('surrender')
      expect(store.mpGameState.isRunning).toBe(false)
      expect(sessionStorage.getItem('nt_mp_match')).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  test('rejoining a live match after a reload surrenders (no replay yet — block D)', () => {
    const store = setupStore()
    sessionStorage.setItem('nt_mp_match', JSON.stringify({ seed: 1, startTime: 1, playerIndex: 0, code: 'AB12' }))
    ws().feed({
      type: ServerMsgType.RoomCreated,
      payload: { room: roomSnapshot({ phase: 'playing' }), token: 't', playerId: 'p1' },
    })
    expect(ws().lastSent().type).toBe(ClientMsgType.Surrender)
    expect(sessionStorage.getItem('nt_mp_match')).toBeNull()
  })

  test('a reconnect while the engine is still alive resumes — nobody is blamed for a reload', () => {
    // The false accusation the 5.1 live test ran into: a dropped WebSocket is not a page reload.
    // With the local engine intact the store must keep playing: no surrender, no forfeit cause,
    // and the match record stays so the game can be finished.
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      ws().feed({ type: ServerMsgType.GameStart, payload: { seed: 12, startTime: Date.now(), playerIndex: 0, league: 'heads_up' } })
      jest.advanceTimersByTime(1)
      expect(sessionStorage.getItem('nt_mp_match')).not.toBeNull()

      ws().close() // the socket dies (nginx idle, a wifi hop); the tab and its engine survive
      jest.advanceTimersByTime(2000) // the reconnect backoff, then the new socket opens
      ws().simulateOpen()
      ws().feed({
        type: ServerMsgType.RoomCreated,
        payload: { room: roomSnapshot({ phase: 'playing' }), token: 't2', playerId: 'p1' },
      })

      const types = ws().sent.map((m: any) => m.type)
      expect(types).not.toContain(ClientMsgType.Surrender)
      expect(store.myOverCause).toBeNull()
      expect(store.inMatch).toBe(true)
      expect(sessionStorage.getItem('nt_mp_match')).not.toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  test('the link test reports losses, round trips and the server counters', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      store.startConnTest(3, 100)
      const probes = () => ws().sent.filter((m: any) => m.type === ClientMsgType.ConnTest)
      const ack = (seq: number) => ({
        type: ServerMsgType.ConnTestAck,
        payload: {
          seq, clientTs: Date.now(), serverTs: Date.now(), playerId: 'p1',
          msgsIn: 9, msgsOut: 4, bytesIn: 1000, bytesOut: 2500,
          transport: { pingsSent: 3, pingsLost: 1, lastPongRttMs: 37 },
        },
      })

      jest.advanceTimersByTime(40)
      ws().feed(ack(1)) // probe 1 (sent at t=0) → 40 ms round trip
      jest.advanceTimersByTime(100) // probe 2 goes out at t=100
      ws().feed(ack(2)) // → 40 ms
      jest.advanceTimersByTime(1360) // probe 3 at t=200 is never answered; the run closes at t=1500

      expect(probes()).toHaveLength(3)
      expect(store.connTestRunning).toBe(false)
      expect(store.connTest).toMatchObject({ sent: 3, received: 2, lost: 1, minRtt: 40, avgRtt: 40, maxRtt: 40, jitter: 0 })
      expect(store.connTest!.server).toMatchObject({
        msgsIn: 9, msgsOut: 4,
        transport: { pingsSent: 3, pingsLost: 1, lastPongRttMs: 37 },
      })
    } finally {
      jest.useRealTimers()
    }
  })

  test('a resync_request retransmits the piece_lock reports the server never saw', () => {
    // The server's replay of our board is behind us: the store must hand the missing locks back
    // from its ring of reported locks (a lost packet is not cheating).
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      ws().feed({ type: ServerMsgType.GameStart, payload: { seed: 5, startTime: Date.now(), playerIndex: 0, league: 'heads_up' } })
      jest.advanceTimersByTime(1)
      for (let i = 0; i < 600; i++) store.mpTick(50) // ~30 s of gravity: pieces lock by themselves

      const locks = () => ws().sent.filter((m: any) => m.type === ClientMsgType.PieceLock)
      const before = locks()
      expect(before.length).toBeGreaterThan(0)
      const lastStep = before[before.length - 1].payload.globalStep

      ws().feed({
        type: ServerMsgType.ResyncRequest,
        payload: { expectedStep: lastStep, gotStep: lastStep + 1, deadline: Date.now() + 3000 },
      })

      const after = locks()
      expect(after).toHaveLength(before.length + 1)
      expect(after[after.length - 1].payload).toEqual(before[before.length - 1].payload)
      expect(store.resyncCount).toBe(1)
    } finally {
      jest.useRealTimers()
    }
  })

  test('a report the server could not parse is told to the player and never retransmitted', () => {
    // PRA4: our own `piece_lock` arrived in a shape the server could not read. Re-sending the same
    // bytes from the ring only burns violation budget, so the store must drop that step and say so.
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      ws().feed({ type: ServerMsgType.GameStart, payload: { seed: 5, startTime: Date.now(), playerIndex: 0, league: 'heads_up' } })
      jest.advanceTimersByTime(1)
      for (let i = 0; i < 600; i++) store.mpTick(50)

      const locks = () => ws().sent.filter((m: any) => m.type === ClientMsgType.PieceLock)
      const before = locks()
      const lastStep = before[before.length - 1].payload.globalStep

      ws().feed({
        type: ServerMsgType.Error,
        payload: {
          code: MpErrorCode.BadRequest,
          message: `Malformed piece_lock payload: x=-1 (шаг ${lastStep})`,
          field: 'x', value: '-1', step: lastStep,
        },
      })
      expect(store.lockRejected).toMatchObject({ step: lastStep, field: 'x', value: '-1' })

      ws().feed({
        type: ServerMsgType.ResyncRequest,
        payload: { expectedStep: lastStep, gotStep: lastStep + 1, deadline: Date.now() + 3000 },
      })
      const after = locks()
      // Only frames sent *after* the resync request count: the refused step must not come back, and
      // since it was the only one missing, nothing at all should be retransmitted.
      expect(after.slice(before.length).map((m: any) => m.payload.globalStep)).toEqual([])
      expect(store.resyncCount).toBe(1)
    } finally {
      jest.useRealTimers()
    }
  })

  test('fast_phrase from the server lands in lastPhrase for the toast', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
    ws().feed({ type: ServerMsgType.FastPhrase, payload: { playerId: 'p2', name: 'Bob', text: 'GG', ts: 1 } })
    expect(store.lastPhrase).toEqual({ playerId: 'p2', name: 'Bob', text: 'GG', ts: 1 })
  })

  test('garbage_arrive lands the rows on the synced applyAt', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      ws().feed({ type: ServerMsgType.GameStart, payload: { seed: 11, startTime: Date.now(), playerIndex: 0, league: 'heads_up' } })
      jest.advanceTimersByTime(1)
      const row = Array(10).fill(6)
      row[0] = 0
      ws().feed({ type: ServerMsgType.GarbageArrive, payload: { arrivals: [{ rows: [row], applyAt: Date.now() + 300 }] } })
      jest.advanceTimersByTime(100)
      expect(store.mpGameState.board[19].every((v) => v === 0)).toBe(true) // not yet
      jest.advanceTimersByTime(250)
      expect(store.mpGameState.board[19][0]).toBe(0)
      expect(store.mpGameState.board[19][1]).toBe(6) // the garbage row rode in at applyAt
    } finally {
      jest.useRealTimers()
    }
  })

  test('pong stamps the clock offset used for the aligned startTime', () => {
    const store = setupStore()
    const serverTs = Date.now() + 5000
    ws().feed({ type: ServerMsgType.Pong, payload: { serverTs } })
    // |serverNow - serverTs| stays inside a millisecond — this drives the countdown math.
    expect(Math.abs(store.serverNow() - serverTs)).toBeLessThanOrEqual(1)
  })
})

// The 5.1 bug report: honest players dying after a legal drop, empty opponent glasses, and a match
// that ends without anyone saying why. The store is the client half of all three fixes.
describe('garbage bookkeeping and match-end notices (5.1 fixes)', () => {
  const holeRow = (color: number) => {
    const row = Array(10).fill(color)
    row[0] = 0 // the engine rejects a garbage row without a hole
    return row
  }

  test('every piece_lock carries how much garbage this board has absorbed', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      ws().feed({ type: ServerMsgType.GameStart, payload: { seed: 5, startTime: Date.now(), playerIndex: 0, league: 'heads_up' } })
      jest.advanceTimersByTime(1)
      ws().feed({ type: ServerMsgType.GarbageArrive, payload: { arrivals: [{ rows: [holeRow(6), holeRow(7)], applyAt: Date.now() }] } })
      jest.advanceTimersByTime(1)
      expect(store.mpGameState.board[19][1]).toBe(6) // two rows landed
      for (let i = 0; i < 60; i++) store.mpTick(250) // gravity locks the hand somewhere on them
      const locks = ws().sent.filter((m) => m.type === ClientMsgType.PieceLock)
      expect(locks.length).toBeGreaterThan(0)
      expect(locks[0].payload.garbageRows).toBeGreaterThanOrEqual(2)
      store.leaveRoom()
    } finally {
      jest.useRealTimers()
    }
  })

  test('a garbage_applied relay lifts the opponent shadow to match their real stack', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
    ws().feed({
      type: ServerMsgType.PieceLockedRelay,
      payload: { playerId: 'p2', lock: { globalStep: 1, pieceType: 'O', x: 0, y: 18, rotation: 0, linesCleared: 0 } },
    })
    // One garbage row arrives: the O that sat on the floor now rides one row up.
    ws().feed({ type: ServerMsgType.GarbageApplied, payload: { playerId: 'p2', groups: [[holeRow(4)]] } })
    const shadow = store.shadows['p2']
    expect(shadow.board[19][1]).toBe(4) // the garbage row itself
    expect(shadow.board[17].filter((v: number) => v !== 0)).toHaveLength(2) // the O, pushed up
    expect(shadow.board[18].filter((v: number) => v !== 0)).toHaveLength(2)
    // Our own shadow is never touched by our opponent's garbage.
    expect(store.shadows['p1']).toBeUndefined()
  })

  test('a dropped seat is announced as a banner notice and a room toast', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
    ws().feed({ type: ServerMsgType.OpponentDropped, payload: { playerId: 'p2', name: 'Гость', returnBy: Date.now() + 120_000 } })
    expect(store.dropNotice?.name).toBe('Гость')
    expect(store.lastEvent).toContain('Гость')
  })

  test('a local top-out ends the match as a topout, not as a surrender', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot({ phase: 'playing' }), token: 't', playerId: 'p1' } })
      ws().feed({ type: ServerMsgType.GameStart, payload: { seed: 3, startTime: Date.now(), playerIndex: 0, league: 'heads_up' } })
      jest.advanceTimersByTime(1)
      // A full-height garbage push leaves the stack nowhere to go: block-out.
      store.mpHandleCommand({ type: CommandType.InsertGarbage, payload: { rows: Array.from({ length: 20 }, () => holeRow(5)) } })
      expect(store.mpGameState.isGameOver).toBe(true)
      expect(ws().lastSent()).toEqual({ type: ClientMsgType.Surrender, payload: { cause: 'topout' } })
      expect(store.myOverCause).toBe('topout')
    } finally {
      jest.useRealTimers()
    }
  })

  test('the drop banner clears once the lost seat is connected again', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot({ phase: 'playing' }), token: 't', playerId: 'p1' } })
    ws().feed({
      type: ServerMsgType.OpponentDropped,
      payload: { playerId: 'p2', name: 'Вова', returnBy: Date.now() + 60_000 },
    })
    expect(store.dropNotice?.name).toBe('Вова')
    ws().feed({
      type: ServerMsgType.RoomSnapshot,
      payload: { room: roomSnapshot({ phase: 'playing' }) },
    })
    expect(store.dropNotice).toBeNull()
  })

  test('a rejoin after a page reload surrenders with cause reload', () => {
    const store = setupStore()
    sessionStorage.setItem('nt_mp_match', JSON.stringify({ seed: 1, startTime: 1, playerIndex: 0, code: 'AB12' }))
    ws().feed({
      type: ServerMsgType.RoomCreated,
      payload: { room: roomSnapshot({ phase: 'playing' }), token: 't', playerId: 'p1' },
    })
    expect(ws().lastSent()).toEqual({ type: ClientMsgType.Surrender, payload: { cause: 'reload' } })
    expect(store.myOverCause).toBe('reload')
  })

  test('an invalid_move verdict is remembered so the result panel can explain itself', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
    expect(store.invalidMoveSeen).toBe(false)
    ws().feed({ type: ServerMsgType.Error, payload: { code: MpErrorCode.InvalidMove, message: 'nope' } })
    expect(store.invalidMoveSeen).toBe(true)
  })
})

// Block E2: elimination notices and the host's force start (shortlist FFA, GDD §3.2/§3.3).
describe('block E2: elimination and force start', () => {
  test('forceStart sends the wire message', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
    store.forceStart()
    expect(ws().lastSent()).toEqual({ type: ClientMsgType.ForceStart })
  })

  test('my own elimination sets the reason and stops the local engine', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      ws().feed({
        type: ServerMsgType.GameStart,
        payload: { seed: 7, startTime: Date.now() + 50, playerIndex: 0, league: 'shortlist', timeLimitSec: 300 },
      })
      jest.advanceTimersByTime(60)
      expect(store.mpGameState.isRunning).toBe(true)

      ws().feed({
        type: ServerMsgType.PlayerEliminated,
        payload: { playerId: 'p1', name: 'Host', reason: 'topout', survivors: ['p2'] },
      })
      expect(store.myEliminatedReason).toBe('topout')
      // The engine is out of the match: ticking no longer produces locks (the board freezes).
      const locksBefore = ws().sent.filter((m) => m.type === ClientMsgType.PieceLock).length
      for (let i = 0; i < 60; i++) store.mpTick(250)
      const locksAfter = ws().sent.filter((m) => m.type === ClientMsgType.PieceLock).length
      expect(locksAfter).toBe(locksBefore)
      // My own elimination is a banner, not a toast about «someone».
      expect(store.lastEvent ?? '').not.toMatch(/выбыл/)
    } finally {
      jest.useRealTimers()
    }
  })

  test('an opponent elimination surfaces as a toast line', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
    ws().feed({
      type: ServerMsgType.PlayerEliminated,
      payload: { playerId: 'p2', name: 'Вова', reason: 'left', survivors: ['p1'] },
    })
    expect(store.myEliminatedReason).toBeNull()
    expect(store.lastEvent).toBe('Вова выбыл')
  })

  test('a new match clears the elimination flag', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      ws().feed({
        type: ServerMsgType.GameStart,
        payload: { seed: 7, startTime: Date.now() + 50, playerIndex: 0, league: 'shortlist', timeLimitSec: 300 },
      })
      ws().feed({
        type: ServerMsgType.PlayerEliminated,
        payload: { playerId: 'p1', name: 'Host', reason: 'invalid_move', survivors: ['p2'] },
      })
      expect(store.myEliminatedReason).toBe('invalid_move')
      ws().feed({
        type: ServerMsgType.GameStart,
        payload: { seed: 8, startTime: Date.now() + 50, playerIndex: 0, league: 'shortlist', timeLimitSec: 300 },
      })
      expect(store.myEliminatedReason).toBeNull()
      expect(store.match?.seed).toBe(8)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('block E3: bo4 rounds and series', () => {
  const bo4Room = (over: Partial<RoomSnapshot> = {}) =>
    roomSnapshot({ league: 'bo4', maxPlayers: 4, ...over })

  test('a snapshot carrying the series seeds the scoreboard', () => {
    const store = setupStore()
    ws().feed({
      type: ServerMsgType.RoomSnapshot,
      payload: {
        room: bo4Room({
          phase: 'playing',
          series: { round: 2, wins: { p1: 1, p2: 0 }, lines: { p1: 30, p2: 12 }, winsNeeded: 3, maxRounds: 5 },
        }),
      },
    })
    expect(store.seriesState?.round).toBe(2)
    expect(store.seriesState?.wins.p1).toBe(1)
    expect(store.seriesState?.winsNeeded).toBe(3)
    expect(store.seriesState?.maxRounds).toBe(5)
  })

  test('round over records the result + series score and freezes the engine', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: bo4Room(), token: 't', playerId: 'p1' } })
      ws().feed({
        type: ServerMsgType.GameStart,
        payload: { seed: 7, startTime: Date.now() + 50, playerIndex: 0, league: 'bo4', timeLimitSec: 90, round: 1 },
      })
      jest.advanceTimersByTime(60)
      expect(store.mpGameState.isRunning).toBe(true)

      ws().feed({
        type: ServerMsgType.RoundOver,
        payload: { round: 1, winnerId: 'p1', reason: 'last_standing', wins: { p1: 1, p2: 0 }, lines: { p1: 20, p2: 5 } },
      })
      expect(store.roundOverInfo?.winnerId).toBe('p1')
      expect(store.roundOverInfo?.reason).toBe('last_standing')
      expect(store.seriesState?.round).toBe(1)
      expect(store.seriesState?.wins.p1).toBe(1)
      // The board is frozen for the break: ticking no longer produces locks.
      const locksBefore = ws().sent.filter((m) => m.type === ClientMsgType.PieceLock).length
      for (let i = 0; i < 60; i++) store.mpTick(250)
      const locksAfter = ws().sent.filter((m) => m.type === ClientMsgType.PieceLock).length
      expect(locksAfter).toBe(locksBefore)
    } finally {
      jest.useRealTimers()
    }
  })

  test('break start arms the countdown; the next round clears it and advances the seed', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: bo4Room(), token: 't', playerId: 'p1' } })
      ws().feed({
        type: ServerMsgType.GameStart,
        payload: { seed: 7, startTime: Date.now() + 50, playerIndex: 0, league: 'bo4', timeLimitSec: 90, round: 1 },
      })
      ws().feed({
        type: ServerMsgType.BreakStart,
        payload: { round: 1, nextRound: 2, nextRoundAt: Date.now() + 5000, wins: { p1: 1, p2: 0 }, lines: { p1: 20, p2: 5 } },
      })
      expect(store.breakInfo?.nextRound).toBe(2)
      // A fresh round (new seed) clears the break and the round flash, and carries the round number.
      ws().feed({
        type: ServerMsgType.GameStart,
        payload: { seed: 8, startTime: Date.now() + 50, playerIndex: 0, league: 'bo4', timeLimitSec: 90, round: 2 },
      })
      expect(store.breakInfo).toBeNull()
      expect(store.roundOverInfo).toBeNull()
      expect(store.match?.seed).toBe(8)
      expect(store.match?.round).toBe(2)
    } finally {
      jest.useRealTimers()
    }
  })

  test('a decided series ends with a points verdict carrying round wins', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: bo4Room(), token: 't', playerId: 'p1' } })
    ws().feed({
      type: ServerMsgType.MatchOver,
      payload: {
        reason: 'points',
        winnerId: 'p1',
        results: [
          { playerId: 'p1', name: 'Host', placement: 1, score: 0, lines: 55, wins: 3 },
          { playerId: 'p2', name: 'Guest', placement: 2, score: 0, lines: 40, wins: 1 },
        ],
      },
    })
    expect(store.matchOverInfo?.reason).toBe('points')
    expect(store.matchOverInfo?.winnerId).toBe('p1')
    expect(store.matchOverInfo?.results[0].wins).toBe(3)
  })
})

// ===== Block E4: spectator mode (design.game/04_SPECTATOR_MODE.md) =====

/** A 10×20 grid of empty cells, with two coloured cells on the bottom row (a seeded stack). */
function seededBoard(): number[][] {
  const grid = Array.from({ length: GAME_CONFIG.boardHeight }, () =>
    Array.from({ length: GAME_CONFIG.boardWidth }, () => 0),
  )
  grid[GAME_CONFIG.boardHeight - 1][0] = 1
  grid[GAME_CONFIG.boardHeight - 1][1] = 2
  return grid
}

describe('block E4: spectator mode', () => {
  test('spectateRoom sends the wire message with the normalized code and the name', () => {
    const store = setupStore()
    store.spectateRoom('ab-12', 'Зритель')
    const msg = ws().lastSent()
    expect(msg.type).toBe(ClientMsgType.SpectateRoom)
    expect(msg.payload.code).toBe('AB12')
    expect(msg.payload.name).toBe('Зритель')
    expect(msg.payload.client).toEqual({ app: 'dev' })
    // A spectator holds no seat: nothing changes locally until the server's welcome arrives.
    expect(store.spectatorMode).toBe(false)
    expect(store.room).toBeNull()
  })

  test('the welcome flips spectator mode, seeds the room and the live boards', () => {
    const store = setupStore()
    ws().feed({
      type: ServerMsgType.SpectatorWelcome,
      payload: {
        room: roomSnapshot({ phase: 'playing' }),
        match: { startTime: Date.now() + 5000, timeLimitSec: 180, league: 'heads_up' },
        boards: [
          { playerId: 'p1', board: seededBoard(), linesCleared: 3, eliminated: false },
          { playerId: 'p2', board: seededBoard(), linesCleared: 0, eliminated: true },
        ],
        series: null,
      },
    })
    expect(store.spectatorMode).toBe(true)
    expect(store.room?.code).toBe('AB12')
    expect(store.myId).toBeNull() // a spectator is not a seat
    expect(store.match?.playerIndex).toBe(-1)
    // Both boards are seeded from the server state (the spectator watches everyone, mid-match or not).
    expect(store.shadows['p1']).toBeTruthy()
    expect(store.shadows['p1'].linesCleared).toBe(3)
    expect(store.shadows['p1'].board.flat().some((v) => v !== 0)).toBe(true)
    expect(store.shadows['p2']).toBeTruthy()
  })

  test('a spectator game_start feeds the clock but never spins up a local engine', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.SpectatorWelcome, payload: { room: roomSnapshot(), match: null, boards: [], series: null } })
    expect(store.spectatorMode).toBe(true)
    ws().feed({
      type: ServerMsgType.GameStart,
      payload: { seed: 5, startTime: Date.now() + 50, playerIndex: -1, league: 'heads_up', timeLimitSec: 180 },
    })
    expect(store.match?.seed).toBe(5)
    // No local engine: the spectator's own game state stays idle (it never plays).
    expect(store.mpGameState.isRunning).toBe(false)
    expect(store.mpGameState.isGameOver).toBe(false)
  })

  test('relayed locks build shadow boards for every seat (a spectator has no "own" board)', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.SpectatorWelcome, payload: { room: roomSnapshot(), match: null, boards: [], series: null } })
    ws().feed({
      type: ServerMsgType.PieceLockedRelay,
      payload: { playerId: 'p1', lock: { globalStep: 1, pieceType: 'O', x: 0, y: 18, rotation: 0, linesCleared: 0 } },
    })
    expect(store.shadows['p1']).toBeTruthy()
    expect(store.shadows['p1'].board.flat().some((v) => v !== 0)).toBe(true)
  })

  test('leaving clears spectator mode and the room', () => {
    const store = setupStore()
    ws().feed({ type: ServerMsgType.SpectatorWelcome, payload: { room: roomSnapshot(), match: null, boards: [], series: null } })
    expect(store.spectatorMode).toBe(true)
    store.leaveRoom()
    expect(store.spectatorMode).toBe(false)
    expect(store.room).toBeNull()
    expect(ws().lastSent().type).toBe(ClientMsgType.LeaveRoom)
  })
})

// Block F (05_RATING §4): the client half of matchmaking — the queue state machine, the pre-match
// popup (§4.2) with its confirm countdown, and the local resets the server cannot message for
// (a collapsed match, a dropped socket, a seated room). Driven through the real handler seam.
describe('block F: matchmaking queue and pre-match popup', () => {
  /** Feeds the production pair: queue_status found immediately followed by match_found. */
  function feedMatchFound(confirmSec = 10): void {
    ws().feed({ type: ServerMsgType.QueueStatus, payload: { state: 'found', waitedSec: 7 } })
    ws().feed({
      type: ServerMsgType.MatchFound,
      payload: {
        matchId: 'm-1',
        league: 'heads_up',
        players: [
          { name: 'Alice', mmr: 1000 },
          { name: 'Bob', mmr: 1010 },
        ],
        confirmSec,
      },
    })
  }

  test('joinQueue sends the wire message with league, name and profileId, and flips queueState', () => {
    const store = setupStore()
    store.joinQueue('Alice', 'shortlist')
    const msg = ws().lastSent()
    expect(msg.type).toBe(ClientMsgType.QueueJoin)
    expect(msg.payload).toMatchObject({ league: 'shortlist', name: 'Alice' })
    expect(msg.payload.profileId).toMatch(/^[0-9a-f-]{36}$/)
    expect(store.queueState).toEqual({ state: 'queued', waitedSec: 0 })
    expect(store.matchFound).toBeNull()
  })

  test('joinQueue while searching is a no-op (no second wire message)', () => {
    const store = setupStore()
    store.joinQueue('Alice', 'heads_up')
    store.joinQueue('Alice', 'bo4')
    const joins = ws().sent.filter((m) => m.type === ClientMsgType.QueueJoin)
    expect(joins).toHaveLength(1)
  })

  test('queue_status queued restarts the ticker from the server waited seconds (a requeue)', () => {
    const store = setupStore()
    store.joinQueue('Alice', 'heads_up')
    ws().feed({ type: ServerMsgType.QueueStatus, payload: { state: 'queued', waitedSec: 42 } })
    expect(store.queueState).toEqual({ state: 'queued', waitedSec: 42 })
    expect(store.queueWaitedSec).toBe(42)
  })

  test('match_found opens the popup with the cards and the countdown', () => {
    const store = setupStore()
    store.joinQueue('Alice', 'heads_up')
    feedMatchFound()
    expect(store.queueState?.state).toBe('found')
    expect(store.matchFound?.players).toEqual([
      { name: 'Alice', mmr: 1000 },
      { name: 'Bob', mmr: 1010 },
    ])
    expect(store.matchFound?.confirmSec).toBe(10)
    expect(store.confirmLeft).toBe(10)
    expect(store.matchConfirmed).toBe(false)
  })

  test('confirmMatch sends queue_confirm; a confirmed seat survives the countdown until the room seats us', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      store.joinQueue('Alice', 'heads_up')
      feedMatchFound()
      store.confirmMatch()
      expect(ws().lastSent()).toEqual({ type: ClientMsgType.QueueConfirm })
      expect(store.matchConfirmed).toBe(true)
      jest.advanceTimersByTime(10_000) // the window lapses — but we confirmed
      expect(store.matchFound).not.toBeNull()
      expect(store.confirmLeft).toBe(0)
      ws().feed({ type: ServerMsgType.RoomCreated, payload: { room: roomSnapshot(), token: 't', playerId: 'p1' } })
      expect(store.room?.code).toBe('AB12')
      expect(store.matchFound).toBeNull()
      expect(store.queueState).toBeNull()
      expect(store.matchConfirmed).toBe(false)
    } finally {
      jest.useRealTimers()
    }
  })

  test('the countdown lapses locally when nobody confirms — no wire message', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      store.joinQueue('Alice', 'heads_up')
      feedMatchFound()
      jest.advanceTimersByTime(9_000)
      expect(store.confirmLeft).toBe(1)
      expect(store.matchFound).not.toBeNull()
      jest.advanceTimersByTime(1_000)
      expect(store.confirmLeft).toBe(0)
      // The server collapsed the match in silence — the local state resets on its own.
      expect(store.matchFound).toBeNull()
      expect(store.queueState).toBeNull()
      const queueMsgs = ws().sent.filter(
        (m) => m.type === ClientMsgType.QueueDecline || m.type === ClientMsgType.QueueLeave,
      )
      expect(queueMsgs).toHaveLength(0)
    } finally {
      jest.useRealTimers()
    }
  })

  test('declineMatch sends queue_decline and clears the local search state', () => {
    const store = setupStore()
    store.joinQueue('Alice', 'heads_up')
    feedMatchFound()
    store.declineMatch()
    expect(ws().lastSent()).toEqual({ type: ClientMsgType.QueueDecline })
    expect(store.matchFound).toBeNull()
    expect(store.queueState).toBeNull()
  })

  test('leaveQueue sends queue_leave and clears the search state', () => {
    const store = setupStore()
    store.joinQueue('Alice', 'heads_up')
    store.leaveQueue()
    expect(ws().lastSent()).toEqual({ type: ClientMsgType.QueueLeave })
    expect(store.queueState).toBeNull()
  })

  test('a socket close during the search clears the queue state (the server dropped us)', () => {
    jest.useFakeTimers()
    try {
      const store = setupStore()
      store.joinQueue('Alice', 'heads_up')
      ws().close()
      expect(store.queueState).toBeNull()
      expect(store.connected).toBe(false)
    } finally {
      jest.useRealTimers()
    }
  })
})
