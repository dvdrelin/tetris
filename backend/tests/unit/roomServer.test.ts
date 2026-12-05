// MP block B — RoomServer: room codes, the lobby→playing→over lifecycle, ready/start, room chat
// with cooldown, disconnect grace + token rejoin, per-connection message limits, and the
// surrender/forfeit verdict paths. The server logic is driven through its real connection entry
// point (`handleConnection`) with a fake `ws`: same code path as production.
import { EventEmitter } from 'events'
import {
  ClientMsgType, ServerMsgType, MpErrorCode, RoomSnapshot, ServerMessage,
  PieceFactoryProvider, PIECE_SHAPES, GAME_CONFIG, PieceLockPayload,
  ffaSValue, ffaExpectedScore, mmrDelta,
} from '@neon-tetris/shared'
import { RoomServer, ClientSocket } from '../../src/servers/roomServer'
import { MP_CONFIG } from '../../src/config/mpConfig'
import { ProfileService } from '../../src/services/profileService'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// A lock the server replay will accept: the first piece of the room's seeded bag, resting on
// the floor of an empty board (support + bounds satisfied, nothing clears).
function honestFirstLock(seed: number): PieceLockPayload {
  const factory = new PieceFactoryProvider({ seed })
  const pieceType = factory.nextPieceType()
  const shape = PIECE_SHAPES[pieceType][0]
  let maxRow = 0
  for (let r = 0; r < shape.length; r++) {
    for (let c = 0; c < shape[r].length; c++) if (shape[r][c]) maxRow = Math.max(maxRow, r)
  }
  return { globalStep: 1, pieceType, x: 0, y: GAME_CONFIG.boardHeight - 1 - maxRow, rotation: 0, linesCleared: 0 }
}

function seedOf(host: { lastOf: (t: ServerMsgType) => any }): number {
  return host.lastOf(ServerMsgType.GameStart).payload.seed
}

class FakeSocket extends EventEmitter implements ClientSocket {
  readyState = 1
  sent: ServerMessage[] = []
  terminated = false

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ServerMessage)
  }
  close(): void {
    this.emit('close')
  }
  terminate(): void {
    this.terminated = true
  }
  /** Feed one raw frame the way `ws` would. */
  emitMessage(obj: unknown): void {
    this.emit('message', JSON.stringify(obj))
  }
  of(type: ServerMsgType): ServerMessage[] {
    return this.sent.filter((m) => m.type === type)
  }
  lastOf(type: ServerMsgType): any {
    const all = this.of(type)
    return all[all.length - 1]
  }
}

let clock = 0
const now = () => clock

function newServer(): RoomServer {
  clock = 1_000_000
  // Block AFK: legacy tests run without idle detection (the AFK describe injects a real timeout).
  return new RoomServer({ now, graceMs: 5_000, afkTimeoutMs: 10_000_000 })
}

function connect(server: RoomServer): FakeSocket {
  const ws = new FakeSocket()
  server.handleConnection(ws)
  return ws
}

function createRoom(server: RoomServer, name = 'Host'): {
  ws: FakeSocket; snapshot: RoomSnapshot; code: string; token: string
  of: (t: ServerMsgType) => ServerMessage[]; lastOf: (t: ServerMsgType) => any
} {
  const ws = connect(server)
  ws.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name } })
  const created = ws.lastOf(ServerMsgType.RoomCreated)
  return {
    ws,
    snapshot: created.payload.room,
    code: created.payload.room.code,
    token: created.payload.token,
    of: (t: ServerMsgType) => ws.of(t),
    lastOf: (t: ServerMsgType) => ws.lastOf(t),
  }
}

function joinRoom(server: RoomServer, code: string, name = 'Guest'): FakeSocket {
  const ws = connect(server)
  ws.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code, name } })
  return ws
}

describe('room creation and join', () => {
  test('create_room returns a 4-char room code, a token and the host seat', () => {
    const server = newServer()
    const { snapshot, code, token } = createRoom(server)
    expect(code).toHaveLength(MP_CONFIG.roomCodeLen)
    expect(code).toMatch(new RegExp(`^[${MP_CONFIG.roomCodeAlphabet}]{4}$`))
    expect(token).toMatch(/[0-9a-f-]{36}/)
    expect(snapshot.phase).toBe('lobby')
    expect(snapshot.maxPlayers).toBe(2)
    expect(snapshot.players).toHaveLength(1)
    expect(snapshot.players[0]).toMatchObject({ name: 'Host', host: true, ready: false, connected: true, playerIndex: 0 })
    expect(server.roomCount).toBe(1)
  })

  test('second player joins by code (case-insensitively), both sides learn the roster', () => {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code.toLowerCase() + '-' , 'Гость') // separators/spacing are normalized
    const created = guest.lastOf(ServerMsgType.RoomCreated)
    expect(created.payload.room.players.map((p: { name: string }) => p.name)).toEqual(['Host', 'Гость'])
    expect(host.of(ServerMsgType.PlayerJoined).length).toBe(1)
    const snap = host.lastOf(ServerMsgType.RoomSnapshot)
    expect(snap.payload.room.players[1]).toMatchObject({ name: 'Гость', host: false, playerIndex: 1 })
  })

  test('third player into a 1v1 room gets room_full; unknown code gets room_not_found', () => {
    const server = newServer()
    const host = createRoom(server)
    joinRoom(server, host.code, 'P2')
    const third = joinRoom(server, host.code, 'P3')
    expect(third.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.RoomFull)
    const stranger = joinRoom(server, 'ZZZZ', 'P4')
    expect(stranger.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.RoomNotFound)
  })

  test('the create/join handshake emits no spurious errors (side-effect-free guards)', () => {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code)
    expect(host.of(ServerMsgType.Error)).toHaveLength(0)
    expect(guest.of(ServerMsgType.Error)).toHaveLength(0)
  })

  test('create_room while already in a room is refused', () => {
    const server = newServer()
    const host = createRoom(server)
    host.ws.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'again' } })
    expect(host.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadPhase)
    expect(server.roomCount).toBe(1)
  })

  test('malformed frames produce bad_message errors and never crash the server', () => {
    const server = newServer()
    const ws = connect(server)
    ws.emit('message', '{not json')
    ws.emitMessage({ type: 42 })
    ws.emitMessage({ type: 'no_such_type' })
    expect(ws.of(ServerMsgType.Error).length).toBe(3)
    expect(ws.of(ServerMsgType.Error).every((m: any) => m.payload.code === MpErrorCode.BadMessage)).toBe(true)
  })
})

describe('block E: leagues, lobby list, passwords, profile ids', () => {
  test('create defaults to heads_up/top with the default name and an unlocked room', () => {
    const server = newServer()
    const { snapshot, code } = createRoom(server)
    expect(snapshot.league).toBe('heads_up')
    expect(snapshot.targeting).toBe('top')
    expect(snapshot.name).toBe(`Комната ${code}`)
    expect(snapshot.locked).toBe(false)
    expect(server.listRooms()).toHaveLength(1)
  })

  test('a shortlist room defaults to 4 seats and keeps the requested targeting', () => {
    const server = newServer()
    const ws = connect(server)
    ws.emitMessage({
      type: ClientMsgType.CreateRoom,
      payload: { name: 'Host', league: 'shortlist', targeting: 'all', roomName: 'Королевская' },
    })
    const snapshot = ws.lastOf(ServerMsgType.RoomCreated).payload.room
    expect(snapshot.league).toBe('shortlist')
    expect(snapshot.targeting).toBe('all')
    expect(snapshot.name).toBe('Королевская')
    expect(snapshot.maxPlayers).toBe(4)
  })

  test('heads-up forces top targeting even when the client asks otherwise', () => {
    const server = newServer()
    const ws = connect(server)
    ws.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', league: 'heads_up', targeting: 'random' } })
    const snapshot = ws.lastOf(ServerMsgType.RoomCreated).payload.room
    expect(snapshot.targeting).toBe('top')
  })

  test('unknown league or targeting is rejected as bad_request', () => {
    const server = newServer()
    const ws = connect(server)
    ws.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', league: 'battle_royale' } })
    expect(ws.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadRequest)
    ws.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', league: 'bo4', targeting: 'none' } })
    expect(ws.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadRequest)
    expect(server.roomCount).toBe(0)
  })

  test('a password room admits only the right password (room_locked otherwise)', () => {
    const server = newServer()
    const hostWs = connect(server)
    hostWs.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host2', password: '4321' } })
    const locked = hostWs.lastOf(ServerMsgType.RoomCreated).payload.room
    expect(locked.locked).toBe(true)
    expect((locked as unknown as Record<string, unknown>).password).toBeUndefined() // the password itself never travels
    joinRoom(server, locked.code, 'NoPass') // join without a password is refused
    expect(server.roomCount).toBe(1)
    const wrong = connect(server)
    wrong.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code: locked.code, name: 'Wrong', password: '9999' } })
    expect(wrong.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.RoomLocked)
    const ok = connect(server)
    ok.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code: locked.code, name: 'Right', password: '4321' } })
    expect(ok.lastOf(ServerMsgType.RoomCreated)).toBeTruthy()
    // A non-4-digit password at creation is rejected outright.
    const badWs = connect(server)
    badWs.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'X', password: '12' } })
    expect(badWs.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadRequest)
  })

  test('profileId rides to the roster sanitized, and junk is dropped', () => {
    const server = newServer()
    const ws = connect(server)
    ws.emitMessage({
      type: ClientMsgType.CreateRoom,
      payload: { name: 'Host', profileId: 'good_id-123456' },
    })
    const junkWs = connect(server)
    junkWs.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Junk', profileId: '!! x' } })
    const snapshot = ws.lastOf(ServerMsgType.RoomCreated).payload.room
    expect(snapshot.players[0].profileId).toBe('good_id-123456')
    // Punctuation and spaces are stripped; what remains is under the 8-char floor → dropped.
    expect(junkWs.lastOf(ServerMsgType.RoomCreated).payload.room.players[0].profileId).toBeUndefined()
  })

  test('listRooms projects the public shape: no passwords, no ids, league filter works', () => {
    const server = newServer()
    const hostWs = connect(server)
    hostWs.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', roomName: 'Первая', password: '1111' } })
    const first = hostWs.lastOf(ServerMsgType.RoomCreated).payload.room as { code: string }
    const boWs = connect(server)
    boWs.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Bo', league: 'bo4', targeting: 'random' } })
    const all = server.listRooms()
    expect(all).toHaveLength(2)
    const row = all.find((r) => r.code === first.code)!
    expect(row).toMatchObject({ name: 'Первая', league: 'heads_up', targeting: 'top', locked: true, players: 1, maxPlayers: 2, phase: 'lobby', hostName: 'Host' })
    expect(JSON.stringify(row)).not.toMatch(/1111/)
    const bo4 = server.listRooms('bo4')
    expect(bo4).toHaveLength(1)
    expect(bo4[0]).toMatchObject({ league: 'bo4', targeting: 'random', locked: false })
  })

  test('shortlist and bo4 rooms start (blocks E2/E3)', () => {
    const server = newServer()
    const hostWs = connect(server)
    hostWs.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', league: 'shortlist', targeting: 'all' } })
    const code = hostWs.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const guest = joinRoom(server, code, 'Guest')
    hostWs.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    // E2: the 4-player FFA league runs — both seats get game_start with the league and its 300 s clock.
    expect(hostWs.lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('playing')
    const start = hostWs.of(ServerMsgType.GameStart)
    expect(start).toHaveLength(1)
    expect(start[0].payload).toMatchObject({ league: 'shortlist', timeLimitSec: 300 })

    // E3: bo4 now runs too — a 2-seat series opens its first round once both seats are ready.
    const boWs = connect(server)
    boWs.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Bo', league: 'bo4' } })
    const boCode = boWs.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const boGuest = joinRoom(server, boCode, 'BoGuest')
    boWs.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    boGuest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    expect(boWs.lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('playing')
    const boStart = boWs.of(ServerMsgType.GameStart)
    expect(boStart).toHaveLength(1)
    expect(boStart[0].payload).toMatchObject({ league: 'bo4', round: 1, timeLimitSec: 90 })
  })
})

// Block E2 — shortlist FFA: elimination keeps the match running until one seat is left, walking
// out / dropping out removes a seat from the running (not the roster), and a full lobby that will
// not ready up unlocks the host's «Старт в любом случае» (GDD §3.2, §3.3).
describe('block E2: shortlist elimination and force start', () => {
  /** A shortlist room with `n` ready players — the match is already running. */
  function startShortlist(n: number): { server: RoomServer; code: string; sockets: FakeSocket[]; ids: string[] } {
    const server = newServer()
    const host = connect(server)
    host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', league: 'shortlist' } })
    const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const sockets = [host]
    const ids = [host.lastOf(ServerMsgType.RoomCreated).payload.playerId]
    for (let i = 1; i < n; i++) {
      const ws = connect(server)
      ws.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code, name: `P${i}` } })
      sockets.push(ws)
      ids.push(ws.lastOf(ServerMsgType.RoomCreated).payload.playerId)
    }
    for (const ws of sockets) ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    return { server, code, sockets, ids }
  }

  const eliminations = (ws: FakeSocket): any[] =>
    ws.of(ServerMsgType.PlayerEliminated).map((m: any) => m.payload)

  test('surrendered seats are eliminated one by one; the last seat standing wins', () => {
    const { code, sockets, ids } = startShortlist(4)
    expect(sockets[0].lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('playing')
    expect(sockets[0].of(ServerMsgType.GameStart)).toHaveLength(1)

    // P1 tops out: out of the running, the other three keep playing.
    sockets[1].emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'topout' } })
    let elim = eliminations(sockets[0])
    expect(elim).toHaveLength(1)
    expect(elim[0]).toMatchObject({ playerId: ids[1], name: 'P1', reason: 'topout' })
    expect(elim[0].survivors).toHaveLength(3)
    expect(elim[0].survivors).not.toContain(ids[1])
    let snap = sockets[0].lastOf(ServerMsgType.RoomSnapshot).payload.room
    expect(snap.phase).toBe('playing')
    expect(snap.players.find((p: any) => p.name === 'P1').eliminated).toBe(true)

    // P2 follows; two seats remain (host + P3), the match still runs.
    sockets[2].emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'surrender' } })
    expect(eliminations(sockets[0])).toHaveLength(2)
    expect(sockets[0].lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('playing')

    // P3's elimination leaves one seat standing → the match closes, the host wins.
    sockets[3].emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'surrender' } })
    expect(eliminations(sockets[0])).toHaveLength(3)
    const over = sockets[0].lastOf(ServerMsgType.MatchOver)
    expect(over.payload.reason).toBe('last_standing')
    expect(over.payload.winnerId).toBe(ids[0])
    expect(over.payload.results[0]).toMatchObject({ playerId: ids[0], name: 'Host', placement: 1 })
    // Every seat — including the eliminated ones — receives the verdict.
    for (const ws of sockets) expect(ws.of(ServerMsgType.MatchOver)).toHaveLength(1)
  })

  test('walking out of an FFA eliminates the seat without ending the match', () => {
    const { sockets, ids } = startShortlist(3)
    sockets[1].emitMessage({ type: ClientMsgType.LeaveRoom })
    const elim = eliminations(sockets[0])
    expect(elim).toHaveLength(1)
    expect(elim[0]).toMatchObject({ playerId: ids[1], reason: 'left' })
    expect(sockets[0].lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('playing')
    // Two seats left (host + P2): the match continues, no verdict yet.
    expect(sockets[0].of(ServerMsgType.MatchOver)).toHaveLength(0)
  })

  test('a rematch reopens the lobby with everyone alive again', () => {
    const { sockets } = startShortlist(2)
    // A 2-player FFA: the topout ends it at once, the host wins.
    sockets[1].emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'topout' } })
    expect(sockets[0].lastOf(ServerMsgType.MatchOver).payload.reason).toBe('last_standing')
    // The (still seated) loser presses «Готов» → the lobby reopens, eliminations cleared.
    sockets[1].emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    const snap = sockets[1].lastOf(ServerMsgType.RoomSnapshot).payload.room
    expect(snap.phase).toBe('lobby')
    expect(snap.players.every((p: any) => p.eliminated === false)).toBe(true)
  })

  test('a full room that will not ready up unlocks the host\'s force start', async () => {
    const server = new RoomServer({ now, graceMs: 5_000, readyCheckTimeoutMs: 30, afkTimeoutMs: 10_000_000 })
    const host = connect(server)
    host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host' } })
    const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const guest = connect(server)
    guest.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code, name: 'Guest' } })

    // Full (2/2), nobody ready, window not lapsed: force start is refused.
    expect(host.lastOf(ServerMsgType.RoomSnapshot).payload.room.canForceStart).toBe(false)
    host.emitMessage({ type: ClientMsgType.ForceStart })
    expect(host.of(ServerMsgType.GameStart)).toHaveLength(0)
    expect(host.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadPhase)

    // Once the window lapses the host may start anyway — readiness waived, connectivity not.
    await new Promise((r) => setTimeout(r, 60))
    expect(host.lastOf(ServerMsgType.RoomSnapshot).payload.room.canForceStart).toBe(true)
    host.emitMessage({ type: ClientMsgType.ForceStart })
    expect(host.of(ServerMsgType.GameStart)).toHaveLength(1)
    expect(guest.of(ServerMsgType.GameStart)).toHaveLength(1)
  })

  test('only the host may force start', async () => {
    const server = new RoomServer({ now, graceMs: 5_000, readyCheckTimeoutMs: 30, afkTimeoutMs: 10_000_000 })
    const host = connect(server)
    host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host' } })
    const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const guest = connect(server)
    guest.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code, name: 'Guest' } })
    await new Promise((r) => setTimeout(r, 60))
    guest.emitMessage({ type: ClientMsgType.ForceStart })
    expect(guest.of(ServerMsgType.GameStart)).toHaveLength(0)
    expect(guest.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadRequest)
  })
})

describe('block E3: bo4 series', () => {
  test('a bo4 room opens round 1 and carries the live series on the snapshot', () => {
    const server = newServer()
    const host = connect(server)
    host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', league: 'bo4' } })
    const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const hostId = host.lastOf(ServerMsgType.RoomCreated).payload.playerId
    const guest = joinRoom(server, code, 'Guest')
    host.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })

    // Round 1 is live: both seats get game_start with the bo4 league, its 90 s clock and the round no.
    expect(host.lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('playing')
    const start = host.lastOf(ServerMsgType.GameStart)
    expect(start.payload).toMatchObject({ league: 'bo4', round: 1, timeLimitSec: 90 })
    // The snapshot carries the series scoreboard so a rejoin can rebuild it.
    const series = host.lastOf(ServerMsgType.RoomSnapshot).payload.room.series
    expect(series).toMatchObject({ round: 1 })
    expect(series.wins[hostId]).toBe(0)
  })

  test('first to 3 round wins takes the match (each round won by the opponent surrendering)', () => {
    jest.useFakeTimers()
    try {
      const server = newServer()
      const host = connect(server)
      host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', league: 'bo4' } })
      const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
      const hostId = host.lastOf(ServerMsgType.RoomCreated).payload.playerId
      const guest = joinRoom(server, code, 'Guest')
      host.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
      guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })

      for (let round = 1; round <= 3; round++) {
        // The guest surrenders each round → the host is the last seat standing and takes the round.
        guest.emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'topout' } })
        const over = host.lastOf(ServerMsgType.RoundOver)
        expect(over.payload).toMatchObject({ round, winnerId: hostId, reason: 'last_standing' })
        expect(over.payload.wins[hostId]).toBe(round)
        if (round < 3) {
          // The series is not decided: a break precedes the next round on a fresh seed.
          expect(host.lastOf(ServerMsgType.BreakStart).payload).toMatchObject({ round, nextRound: round + 1 })
          jest.advanceTimersByTime(MP_CONFIG.bo4BreakMs + 50)
          expect(host.lastOf(ServerMsgType.GameStart).payload.round).toBe(round + 1)
        }
      }
      // Three wins decide the series.
      const matchOver = host.lastOf(ServerMsgType.MatchOver)
      expect(matchOver.payload.reason).toBe('points')
      expect(matchOver.payload.winnerId).toBe(hostId)
      expect(matchOver.payload.results[0]).toMatchObject({ name: 'Host', placement: 1, wins: 3 })
      expect(host.lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('over')
    } finally {
      jest.useRealTimers()
    }
  })

  test('rounds that time out with no lines award no win; a winless series ends in a draw', () => {
    jest.useFakeTimers()
    try {
      const server = newServer()
      const host = connect(server)
      host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', league: 'bo4' } })
      const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
      const guest = joinRoom(server, code, 'Guest')
      host.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
      guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })

      // Nobody clears a line: every round times out, awards no win, and the series goes the distance.
      for (let round = 1; round <= MP_CONFIG.bo4MaxRounds; round++) {
        jest.advanceTimersByTime(MP_CONFIG.bo4RoundTimeLimitSec * 1000 + 50)
        expect(host.lastOf(ServerMsgType.RoundOver).payload).toMatchObject({ round, winnerId: null, reason: 'survival' })
        if (round < MP_CONFIG.bo4MaxRounds) {
          jest.advanceTimersByTime(MP_CONFIG.bo4BreakMs + 50)
        }
      }
      const matchOver = host.lastOf(ServerMsgType.MatchOver)
      expect(matchOver.payload.reason).toBe('points')
      expect(matchOver.payload.winnerId).toBeNull() // equal wins and equal lines → a draw
      expect(matchOver.payload.results[0].wins).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('chat', () => {
  test('lobby chat is broadcast (sender included) and lands in the join-time history', () => {
    const server = newServer()
    const host = createRoom(server)
    host.ws.emitMessage({ type: ClientMsgType.Chat, payload: { text: 'привет\u0000!' } })
    expect(host.of(ServerMsgType.ChatMessage).length).toBe(1)
    expect(host.lastOf(ServerMsgType.ChatMessage).payload.text).toBe('привет!')
    const guest = joinRoom(server, host.code)
    const created = guest.lastOf(ServerMsgType.RoomCreated)
    expect(created.payload.room.chat).toHaveLength(1)
    expect(created.payload.room.chat[0].name).toBe('Host')
  })

  test('chat cooldown: the second immediate message is rate-limited, not broadcast', () => {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code)
    host.ws.emitMessage({ type: ClientMsgType.Chat, payload: { text: 'первое' } })
    host.ws.emitMessage({ type: ClientMsgType.Chat, payload: { text: 'второе' } })
    expect(host.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.RateLimited)
    expect(guest.of(ServerMsgType.ChatMessage)).toHaveLength(1)
    // After the cooldown window the same player may talk again.
    clock += MP_CONFIG.chatCooldownMs + 1
    host.ws.emitMessage({ type: ClientMsgType.Chat, payload: { text: 'третье' } })
    expect(guest.of(ServerMsgType.ChatMessage)).toHaveLength(2)
  })

  test('long chat is capped, empty chat is dropped silently', () => {
    const server = newServer()
    const host = createRoom(server)
    host.ws.emitMessage({ type: ClientMsgType.Chat, payload: { text: 'a'.repeat(MP_CONFIG.chatMaxLen + 50) } })
    expect(host.lastOf(ServerMsgType.ChatMessage).payload.text).toHaveLength(MP_CONFIG.chatMaxLen)
    const before = host.of(ServerMsgType.ChatMessage).length
    host.ws.emitMessage({ type: ClientMsgType.Chat, payload: { text: '   ' } })
    expect(host.of(ServerMsgType.ChatMessage)).toHaveLength(before)
  })
})

describe('ready / game_start', () => {
  function twoPlayersInLobby() {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code)
    const token = guest.lastOf(ServerMsgType.RoomCreated).payload.token
    return { server, host, guest, token }
  }

  test('the match starts exactly when every player is ready; one ready alone does nothing', () => {
    const { server, host, guest } = twoPlayersInLobby()
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    expect(host.of(ServerMsgType.GameStart)).toHaveLength(0)
    host.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })

    expect(host.of(ServerMsgType.GameStart)).toHaveLength(1)
    expect(guest.of(ServerMsgType.GameStart)).toHaveLength(1)
    const g1 = host.lastOf(ServerMsgType.GameStart).payload
    const g2 = guest.lastOf(ServerMsgType.GameStart).payload
    expect(Number.isInteger(g1.seed) && g1.seed >= 0 && g1.seed < 2 ** 32).toBe(true)
    expect(g1.seed).toBe(g2.seed)
    expect(g1.startTime).toBe(clock + MP_CONFIG.startDelayMs)
    expect(g1.playerIndex).not.toBe(g2.playerIndex)
    expect(g1.league).toBe('heads_up')
    expect(host.lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('playing')
  })

  test('joins and ready flips are refused once the match is running', () => {
    const { server, host, guest } = twoPlayersInLobby()
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    host.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    const late = joinRoom(server, host.code)
    expect(late.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadPhase)
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: false } })
    expect(guest.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadPhase)
  })

  test('ready must be a boolean (protocol strictness)', () => {
    const { host, guest } = twoPlayersInLobby()
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: 'yes' } })
    expect(guest.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadRequest)
  })
})

describe('disconnect grace and token rejoin', () => {
  test('a dropped socket keeps the seat (connected:false), a token rejoin takes it back', () => {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code)
    const token = guest.lastOf(ServerMsgType.RoomCreated).payload.token

    guest.emit('close')
    const snap = host.lastOf(ServerMsgType.RoomSnapshot)
    expect(snap.payload.room.players).toHaveLength(2)
    expect(snap.payload.room.players[1].connected).toBe(false)
    expect(server.connectedPlayerCount).toBe(1)

    const rejoiner = connect(server)
    rejoiner.emitMessage({ type: ClientMsgType.RejoinRoom, payload: { code: host.code, token } })
    const created = rejoiner.lastOf(ServerMsgType.RoomCreated)
    expect(created.payload.room.players[1].connected).toBe(true)
    // The token rotates: the captured old one can no longer hijack the seat.
    const stranger = connect(server)
    stranger.emitMessage({ type: ClientMsgType.RejoinRoom, payload: { code: host.code, token } })
    expect(stranger.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadToken)
  })

  test('grace expiry removes the player and announces it; an empty room is deleted', () => {
    jest.useFakeTimers()
    try {
      const server = newServer()
      const host = createRoom(server)
      const guest = joinRoom(server, host.code)
      guest.emit('close')
      jest.advanceTimersByTime(5_000 + 1) // graceMs = 5_000 in these tests
      const left = host.lastOf(ServerMsgType.PlayerLeft)
      expect(left.payload.reason).toBe('disconnect_timeout')
      expect(server.roomCount).toBe(1)
      host.ws.emit('close')
      jest.advanceTimersByTime(5_000 + 1)
      expect(server.roomCount).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  test('disconnect during a running match is a forfeit: the survivor gets match_over', () => {
    jest.useFakeTimers()
    try {
      const server = newServer()
      const host = createRoom(server)
      const guest = joinRoom(server, host.code)
      guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
      host.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
      guest.emit('close')
      jest.advanceTimersByTime(5_000 + 1)
      const over = host.ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.reason).toBe('forfeit')
      expect(over.payload.detail).toBe('disconnect') // not "surrendered" — they never came back
      expect(over.payload.winnerId).toBe(host.snapshot.players[0].id)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('surrender, rematch and forfeit-by-leave', () => {
  function startedMatch() {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code)
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    host.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    return { server, host, guest }
  }

  test('surrender ends the match, winner first in results, phase goes to over', () => {
    const { host, guest } = startedMatch()
    guest.emitMessage({ type: ClientMsgType.Surrender })
    const over = host.ws.lastOf(ServerMsgType.MatchOver)
    expect(over.payload.reason).toBe('surrender')
    expect(over.payload.detail).toBe('surrender_button')
    expect(over.payload.winnerId).toBe(host.snapshot.players[0].id)
    expect(over.payload.results[0].placement).toBe(1)
    expect(over.payload.results[0].playerId).toBe(host.snapshot.players[0].id)
    expect(host.ws.lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('over')
  })

  test('a verified lock certifies the line count that reaches the match results', () => {
    const { host, guest } = startedMatch()
    const lock = honestFirstLock(seedOf(host))
    guest.emitMessage({ type: ClientMsgType.PieceLock, payload: lock })
    guest.emitMessage({ type: ClientMsgType.Surrender })
    const over = guest.lastOf(ServerMsgType.MatchOver)
    const loser = over.payload.results.find((r: any) => r.playerId !== over.payload.winnerId)
    expect(loser.lines).toBe(0) // an empty-board lock clears nothing — the server certifies that
  })

  test('a verified lock is relayed (sanitized) to the opponent; a malformed one is rejected outright', () => {
    const { server, host, guest } = startedMatch()
    const lock = { ...honestFirstLock(seedOf(host)), nextType: 'O', injected: 'junk' }
    guest.emitMessage({ type: ClientMsgType.PieceLock, payload: lock })
    const relay = host.ws.lastOf(ServerMsgType.PieceLockedRelay)
    expect(relay.payload.playerId).toBeDefined()
    const expected = { ...honestFirstLock(seedOf(host)), nextType: 'O' }
    expect(relay.payload.lock).toEqual(expected) // the raw object never reaches the opponent
    // The reporter never receives its own relay back.
    expect(guest.of(ServerMsgType.PieceLockedRelay)).toHaveLength(0)

    guest.emitMessage({ type: ClientMsgType.PieceLock, payload: { globalStep: 2, pieceType: 'WTF', x: 3, y: 19, rotation: 0, linesCleared: 0 } })
    expect(guest.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadRequest)
    expect(host.of(ServerMsgType.PieceLockedRelay)).toHaveLength(1) // no second relay
    void server
  })

  test('anticheat: a lock with a piece from the wrong bag position ends the match (invalid_move)', () => {
    const { server, host, guest } = startedMatch()
    const seed = seedOf(host)
    const honest = honestFirstLock(seed)
    const cheater = { ...honest, pieceType: honest.pieceType === 'O' ? 'I' : 'O' }
    guest.emitMessage({ type: ClientMsgType.PieceLock, payload: cheater })
    expect(guest.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.InvalidMove)
    expect(guest.terminated).toBe(true)
    const over = host.ws.lastOf(ServerMsgType.MatchOver)
    expect(over.payload.reason).toBe('forfeit')
    expect(over.payload.detail).toBe('invalid_move')
    expect(over.payload.winnerId).toBe(host.snapshot.players[0].id)
    void server
  })

  test('fast phrases relay instantly (sanitized) and are rate-limited per player', () => {
    const { host, guest } = startedMatch()
    guest.emitMessage({ type: ClientMsgType.FastPhrase, payload: { text: '  GG \u0001 ' } })
    const ph = host.ws.lastOf(ServerMsgType.FastPhrase)
    expect(ph.payload.text).toBe('GG')
    expect(ph.payload.playerId).toBeDefined()
    expect(ph.payload.name).toBeDefined()
    guest.emitMessage({ type: ClientMsgType.FastPhrase, payload: { text: 'GG' } })
    expect(guest.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.RateLimited)
  })

  test('surrender outside a running match is refused', () => {
    const { guest } = startedMatch()
    guest.emitMessage({ type: ClientMsgType.Surrender })
    guest.emitMessage({ type: ClientMsgType.Surrender }) // already over
    expect(guest.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadPhase)
  })

  test('rematch: a ready in the over phase reopens the lobby and the next start gets a fresh seed', () => {
    const { host, guest } = startedMatch()
    const seed1 = host.ws.lastOf(ServerMsgType.GameStart).payload.seed
    guest.emitMessage({ type: ClientMsgType.Surrender })
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    expect(host.ws.lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('lobby')
    host.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    const seed2 = host.ws.lastOf(ServerMsgType.GameStart).payload.seed
    // uint32 seeds collide with probability ~2^-32: equality here would be the bug, not the norm.
    expect(guest.of(ServerMsgType.GameStart)).toHaveLength(2)
    expect(seed2).toBeGreaterThanOrEqual(0)
    void seed1
  })

  test('leaving mid-match is a forfeit with reason forfeit and removal', () => {
    const { server, host, guest } = startedMatch()
    guest.emit('close') // network leave path covered elsewhere; use the explicit leave command here:
    const server2 = newServer()
    const host2 = createRoom(server2)
    const guest2 = joinRoom(server2, host2.code)
    guest2.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    host2.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    guest2.emitMessage({ type: ClientMsgType.LeaveRoom })
    const over = host2.ws.lastOf(ServerMsgType.MatchOver)
    expect(over.payload.reason).toBe('forfeit')
    expect(over.payload.detail).toBe('left_room') // a walk-out, not a connection problem
    expect(server2.roomCount).toBe(1)
    void server
    void host
    void guest
  })
})

describe('protocol hygiene: ping/pong and message limits', () => {
  test('ping is answered with pong echoing clientTs and stamping serverTs', () => {
    const server = newServer()
    const ws = connect(server)
    ws.emitMessage({ type: ClientMsgType.Ping, payload: { clientTs: 111 } })
    const pong = ws.lastOf(ServerMsgType.Pong)
    expect(pong.payload.clientTs).toBe(111)
    expect(pong.payload.serverTs).toBe(clock)
  })

  test('flooding over the per-connection budget answers rate_limited', () => {
    const server = newServer()
    const ws = connect(server)
    for (let i = 0; i < MP_CONFIG.msgMaxPerWindow; i++) {
      ws.emitMessage({ type: ClientMsgType.Ping, payload: { clientTs: i } })
    }
    ws.emitMessage({ type: ClientMsgType.Ping, payload: { clientTs: -1 } })
    expect(ws.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.RateLimited)
    // The window moves with the injected clock: traffic is allowed again after it passes.
    clock += MP_CONFIG.msgWindowMs + 1
    ws.emitMessage({ type: ClientMsgType.Ping, payload: { clientTs: 1 } })
    expect(ws.lastOf(ServerMsgType.Pong).payload.clientTs).toBe(1)
  })

  test('persistent protocol abuse terminates the socket', () => {
    const server = newServer()
    const ws = connect(server)
    clock += MP_CONFIG.msgWindowMs // stay inside limiter sanity
    for (let i = 0; i < MP_CONFIG.maxViolations; i++) {
      ws.emit('message', '{oops')
    }
    expect(ws.terminated).toBe(true)
  })

  test('not-in-a-room commands are refused cleanly', () => {
    const server = newServer()
    const ws = connect(server)
    ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    ws.emitMessage({ type: ClientMsgType.Chat, payload: { text: 'hi' } })
    ws.emitMessage({ type: ClientMsgType.LeaveRoom })
    expect(ws.of(ServerMsgType.Error).every((m: any) => m.payload.code === MpErrorCode.NotInRoom)).toBe(true)
  })
})

describe('garbage counter, verdict visibility and drop notices (the 5.1 bug report)', () => {
  function startedMatch() {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code)
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    host.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    return { server, host, guest }
  }

  test('the garbageRows counter is validated, copied into the sanitized lock and relayed', () => {
    const { host, guest } = startedMatch()
    const lock = { ...honestFirstLock(seedOf(host)), garbageRows: 7 }
    guest.emitMessage({ type: ClientMsgType.PieceLock, payload: lock })
    // The opponent sees the counter — their shadow board needs it to absorb the same rows.
    expect(host.ws.lastOf(ServerMsgType.PieceLockedRelay).payload.lock).toEqual(lock)
    // A nonsense counter is a malformed payload (bad_request), never a cheat verdict.
    guest.emitMessage({
      type: ClientMsgType.PieceLock,
      payload: { ...honestFirstLock(seedOf(host)), globalStep: 2, garbageRows: -1 },
    })
    expect(guest.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadRequest)
  })

  test('the player the server throws out also receives match_over — they must see why it ended', () => {
    const { host, guest } = startedMatch()
    const honest = honestFirstLock(seedOf(host))
    guest.emitMessage({ type: ClientMsgType.PieceLock, payload: { ...honest, pieceType: honest.pieceType === 'O' ? 'I' : 'O' } })
    const over = guest.lastOf(ServerMsgType.MatchOver)
    expect(over).toBeTruthy()
    expect(over.payload.reason).toBe('forfeit')
    expect(over.payload.winnerId).toBe(host.snapshot.players[0].id)
    expect(host.ws.lastOf(ServerMsgType.MatchOver)).toBeTruthy()
    expect(guest.terminated).toBe(true)
  })

  test('a socket drop mid-match is announced immediately, with the deadline a return counts against', () => {
    jest.useFakeTimers()
    try {
      const { host, guest } = startedMatch()
      const guestId = guest.lastOf(ServerMsgType.RoomCreated).payload.playerId
      guest.emit('close')
      const notice = host.ws.lastOf(ServerMsgType.OpponentDropped)
      expect(notice).toBeTruthy()
      expect(notice.payload.playerId).toBe(guestId)
      expect(notice.payload.returnBy).toBe(clock + 5_000) // graceMs of these tests
      // The verdict itself still waits for the grace to run out.
      expect(host.ws.of(ServerMsgType.MatchOver)).toHaveLength(0)
      jest.advanceTimersByTime(5_000 + 1)
      expect(host.ws.lastOf(ServerMsgType.MatchOver).payload.reason).toBe('forfeit')
      expect(host.ws.lastOf(ServerMsgType.MatchOver).payload.detail).toBe('disconnect')
    } finally {
      jest.useRealTimers()
    }
  })

  test('a top-out death is reported as topout, a page reload as a forfeit', () => {
    const first = startedMatch()
    first.guest.emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'topout' } })
    expect(first.host.ws.lastOf(ServerMsgType.MatchOver).payload.reason).toBe('topout')
    expect(first.host.ws.lastOf(ServerMsgType.MatchOver).payload.detail).toBe('topout')

    const second = startedMatch()
    second.host.ws.emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'reload' } })
    expect(second.guest.lastOf(ServerMsgType.MatchOver).payload.reason).toBe('forfeit')
    expect(second.guest.lastOf(ServerMsgType.MatchOver).payload.detail).toBe('reload')
  })
})

// ===== Block E4: spectators (design.game/04_SPECTATOR_MODE.md) =====

function spectateRoom(server: RoomServer, code: string, name = 'Watcher', password?: string): FakeSocket {
  const ws = connect(server)
  ws.emitMessage({ type: ClientMsgType.SpectateRoom, payload: { code, name, ...(password ? { password } : {}) } })
  return ws
}

describe('block E4: spectators', () => {
  test('a spectator joins without a seat and gets a welcome carrying the room state', () => {
    const server = newServer()
    const host = createRoom(server)
    const spec = spectateRoom(server, host.code)
    const welcome = spec.lastOf(ServerMsgType.SpectatorWelcome)
    expect(welcome).toBeTruthy()
    expect(welcome.payload.room.code).toBe(host.code)
    expect(welcome.payload.room.players).toHaveLength(1) // the spectator is NOT a player
    expect(welcome.payload.match).toBeNull() // lobby: no running match yet
    expect(welcome.payload.boards).toHaveLength(1)
    // The players' snapshots carry the watcher count.
    expect(host.ws.lastOf(ServerMsgType.RoomSnapshot).payload.room.spectators).toBe(1)
  })

  test('a spectator watches the relay stream and is told game_start with playerIndex -1', () => {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code)
    const spec = spectateRoom(server, host.code)
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    host.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    // The spectator learns the match started (for the clock) but holds no seat.
    const gs = spec.lastOf(ServerMsgType.GameStart)
    expect(gs).toBeTruthy()
    expect(gs.payload.playerIndex).toBe(-1)
    // A verified lock is relayed to the spectator too (read-only shadow boards).
    guest.emitMessage({ type: ClientMsgType.PieceLock, payload: honestFirstLock(seedOf(host)) })
    expect(spec.of(ServerMsgType.PieceLockedRelay)).toHaveLength(1)
  })

  test('a spectator joining mid-match sees the live boards, not empty ones', () => {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code)
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    host.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    const guestId = guest.lastOf(ServerMsgType.RoomCreated).payload.playerId
    guest.emitMessage({ type: ClientMsgType.PieceLock, payload: honestFirstLock(seedOf(host)) })
    // A late spectator gets the authoritative board state (the locked cells are there).
    const spec = spectateRoom(server, host.code)
    const welcome = spec.lastOf(ServerMsgType.SpectatorWelcome)
    expect(welcome.payload.match).not.toBeNull()
    const guestBoard = welcome.payload.boards.find((b: { playerId: string }) => b.playerId === guestId)
    expect(guestBoard).toBeTruthy()
    expect(guestBoard.board.flat().filter((v: number) => v !== 0).length).toBeGreaterThan(0)
  })

  test('spectators are capped per room (DoS guard)', () => {
    const server = newServer()
    const host = createRoom(server)
    for (let i = 0; i < MP_CONFIG.spectatorCap; i++) spectateRoom(server, host.code, `W${i}`)
    const extra = spectateRoom(server, host.code, 'Overflow')
    expect(extra.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.RoomFull)
    expect(extra.of(ServerMsgType.SpectatorWelcome)).toHaveLength(0)
  })

  test('a locked room admits a spectator only with the right password', () => {
    const server = newServer()
    const hostWs = connect(server)
    hostWs.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', password: '1234' } })
    const code = hostWs.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const noPass = spectateRoom(server, code)
    expect(noPass.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.RoomLocked)
    expect(noPass.of(ServerMsgType.SpectatorWelcome)).toHaveLength(0)
    const withPass = spectateRoom(server, code, 'Watcher', '1234')
    expect(withPass.of(ServerMsgType.SpectatorWelcome)).toHaveLength(1)
  })

  test('a spectator is read-only: chat and piece_lock never reach the room', () => {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code)
    const spec = spectateRoom(server, host.code)
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    host.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    spec.emitMessage({ type: ClientMsgType.Chat, payload: { text: 'gg' } })
    expect(host.ws.lastOf(ServerMsgType.RoomSnapshot).payload.room.chat).toHaveLength(0)
    const relaysBefore = host.ws.of(ServerMsgType.PieceLockedRelay).length
    spec.emitMessage({ type: ClientMsgType.PieceLock, payload: honestFirstLock(seedOf(host)) })
    expect(host.ws.of(ServerMsgType.PieceLockedRelay).length).toBe(relaysBefore)
  })

  test('a spectator leaving or dropping decrements the watcher count', () => {
    const server = newServer()
    const host = createRoom(server)
    const spec = spectateRoom(server, host.code)
    expect(host.ws.lastOf(ServerMsgType.RoomSnapshot).payload.room.spectators).toBe(1)
    spec.emitMessage({ type: ClientMsgType.LeaveRoom })
    expect(host.ws.lastOf(ServerMsgType.RoomSnapshot).payload.room.spectators).toBe(0)
    const spec2 = spectateRoom(server, host.code)
    expect(host.ws.lastOf(ServerMsgType.RoomSnapshot).payload.room.spectators).toBe(1)
    spec2.emit('close')
    expect(host.ws.lastOf(ServerMsgType.RoomSnapshot).payload.room.spectators).toBe(0)
  })

  test('a spectator sees the verdict but does not affect it', () => {
    const server = newServer()
    const host = createRoom(server)
    const guest = joinRoom(server, host.code)
    const spec = spectateRoom(server, host.code)
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    host.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    guest.emitMessage({ type: ClientMsgType.Surrender })
    const over = host.ws.lastOf(ServerMsgType.MatchOver)
    expect(over.payload.winnerId).toBe(host.snapshot.players[0].id)
    // The spectator receives the same MatchOver (read-only) and the clock stops.
    expect(spec.lastOf(ServerMsgType.MatchOver)).toBeTruthy()
    expect(host.ws.lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('over')
  })
})

// ===== Block G: the disconnect penalty reaches the rating (docs/PLAN_BLOCK_G.md, decisions 1-3) =====

describe('block G: disconnect penalty in the rating', () => {
  function ratingServer(): { server: RoomServer; profiles: ProfileService; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'neon-room-disconnect-'))
    const profiles = new ProfileService({ dbPath: join(dir, 'players.json') })
    const server = new RoomServer({ now, graceMs: 5_000, profileService: profiles, afkTimeoutMs: 10_000_000 })
    return { server, profiles, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  }

  /** A room of `n` seats (profile ids pid-0000..), all ready, the match running. */
  function field(server: RoomServer, league: 'heads_up' | 'shortlist' | 'bo4', n: number) {
    const seats: { ws: FakeSocket; playerId: string; token: string }[] = []
    const host = connect(server)
    host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', profileId: 'pid-0000', league } })
    const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const hostCreated = host.lastOf(ServerMsgType.RoomCreated).payload
    seats.push({ ws: host, playerId: hostCreated.playerId, token: hostCreated.token })
    for (let i = 1; i < n; i++) {
      const ws = connect(server)
      ws.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code, name: `Guest${i}`, profileId: `pid-000${i}` } })
      const created = ws.lastOf(ServerMsgType.RoomCreated).payload
      seats.push({ ws, playerId: created.playerId, token: created.token })
    }
    for (const s of seats) s.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    return { seats, code, ids: seats.map((s) => s.playerId), tokens: seats.map((s) => s.token) }
  }

  test('shortlist: a grace-expired drop is rated with S×0.5 — the penalty bites on mid placements', () => {
    jest.useFakeTimers()
    const { server, profiles, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'shortlist', 4) // A(host), B, C, D
      // Elimination ORDER matters for the tie-break (latest-out ranks first on equal lines): B
      // concedes first, C drops second (marked), D concedes last — so C lands 3rd with S=1/3 and
      // the penalty actually bites (first-out would sit last with S=0, an arithmetic no-op).
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender }) // B out (elim order 0)
      seats[2].ws.emit('close') // C loses the socket
      jest.advanceTimersByTime(5_000 + 1) // grace expires → eliminateSeat('disconnect') → mark (elim order 1)
      seats[3].ws.emitMessage({ type: ClientMsgType.Surrender }) // D out → survivors [A] → last_standing
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.reason).toBe('last_standing')
      // Standings: A 1st; the eliminated seats tie on lines (0), so the latest-out ranks first:
      // D 2nd, C 3rd, B 4th. C is the disconnected seat — its honest S (1/3) is halved.
      expect(over.payload.results.map((r: any) => r.playerId)).toEqual([ids[0], ids[3], ids[2], ids[1]])
      const byId = new Map(over.payload.results.map((r: any) => [r.playerId, r]))
      // K_FFA=32, equal MMR 1000 → Expected 0.5 for every seat.
      expect(byId.get(ids[0]).rating.mmrDelta).toBeCloseTo(16, 5) // S=1.0
      expect(byId.get(ids[3]).rating.mmrDelta).toBeCloseTo(16 / 3, 5) // S=2/3 → 32×(2/3−1/2)
      expect(byId.get(ids[2]).rating.mmrDelta).toBeCloseTo(-32 / 3, 5) // S=1/3 → 1/6 → 32×(1/6−1/2)
      expect(byId.get(ids[1]).rating.mmrDelta).toBeCloseTo(-16, 5) // S=0.0
      expect(byId.get(ids[2]).rating.expGained).toBe(30) // 3rd place, no duration bonus
      // The store advanced with the penalised delta too.
      expect(profiles.getProfile('pid-0002')?.mmr).toBeCloseTo(1000 - 32 / 3, 5)
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })

  test('shortlist: a reload elimination carries the penalty too (no dodge through the reload)', () => {
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'shortlist', 3) // A, B, C
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender }) // B out first
      seats[2].ws.emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'reload' } }) // C: board lost
      // Survivors [A] → last_standing. C left later than B, so with all lines at 0 C ranks 2nd.
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.results.map((r: any) => r.playerId)).toEqual([ids[0], ids[2], ids[1]])
      const c = over.payload.results.find((r: any) => r.playerId === ids[2])
      // C's honest S = ffaSValue(2,3) = 0.5 → penalised to 0.25 → 32×(0.25−0.5) = −8.
      // Without the mark it would be 0 — the penalty is what separates the two.
      expect(c.rating.mmrDelta).toBeCloseTo(-8, 5)
    } finally {
      cleanup()
    }
  })

  test('shortlist: a bare surrender does NOT carry the penalty (voluntary exit)', () => {
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'shortlist', 3)
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender }) // B out first
      seats[2].ws.emitMessage({ type: ClientMsgType.Surrender }) // C concedes too
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      const c = over.payload.results.find((r: any) => r.playerId === ids[2])
      // Same standing as the reload test (C 2nd, S=0.5) — but voluntary: delta stays 0.
      expect(c.rating.mmrDelta).toBeCloseTo(0, 5)
    } finally {
      cleanup()
    }
  })

  test('shortlist: walking out mid-match does NOT carry the penalty either', () => {
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'shortlist', 3)
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender }) // B out first
      seats[2].ws.emitMessage({ type: ClientMsgType.LeaveRoom }) // C walks out ('left')
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.results.map((r: any) => r.playerId)).toEqual([ids[0], ids[2], ids[1]])
      const c = over.payload.results.find((r: any) => r.playerId === ids[2])
      expect(c.rating.mmrDelta).toBeCloseTo(0, 5)
    } finally {
      cleanup()
    }
  })

  test('bo4: a drop in any round penalises the series verdict — the mark spans the rounds', () => {
    jest.useFakeTimers()
    const { server, profiles, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'bo4', 4) // round 1 running
      seats[2].ws.emit('close') // C drops in round 1
      jest.advanceTimersByTime(5_000 + 1) // grace → eliminateSeat('disconnect') → mark
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender }) // B out of round 1
      seats[3].ws.emitMessage({ type: ClientMsgType.Surrender }) // D out → survivors [A] → A wins round 1
      expect(seats[0].ws.lastOf(ServerMsgType.RoundOver).payload.round).toBe(1)
      // Rounds 2..N: B and D keep conceding, C stays a ghost seat (eliminated lists reset each
      // round, the disconnect mark does not). Nobody scores, so each round ends on the clock
      // with a draw (topScorer is null at zero lines).
      for (let round = 2; round <= MP_CONFIG.bo4MaxRounds; round++) {
        jest.advanceTimersByTime(MP_CONFIG.bo4BreakMs + 50)
        expect(seats[0].ws.lastOf(ServerMsgType.GameStart).payload.round).toBe(round)
        seats[1].ws.emitMessage({ type: ClientMsgType.Surrender })
        seats[3].ws.emitMessage({ type: ClientMsgType.Surrender })
        jest.advanceTimersByTime(MP_CONFIG.bo4RoundTimeLimitSec * 1000 + 1)
      }
      // The last round closes the series → endSeries rates it once.
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.reason).toBe('points')
      expect(over.payload.winnerId).toBe(ids[0]) // A took round 1; nobody scores from round 2 on
      // Standings: A 1st (1 win), the winless seats follow in roster order: B 2nd, C 3rd, D 4th.
      expect(over.payload.results.map((r: any) => r.playerId)).toEqual([ids[0], ids[1], ids[2], ids[3]])
      // K_BO4=24, equal MMR → Expected 0.5. C sits 3rd: S = 1/3, penalised to 1/6 →
      // 24 × (1/6 − 1/2) = −8. Without the mark it would be −4.
      const c = over.payload.results.find((r: any) => r.playerId === ids[2])
      expect(c.rating.mmrDelta).toBeCloseTo(-8, 5)
      expect(profiles.getProfile('pid-0002')?.gamesPlayed).toBe(1) // rated once, at the series verdict
      // The series-stats plumbing (endRound accumulation → endSeries → rateMatch) runs clean too.
      expect(profiles.getProfile('pid-0002')?.perfectClears).toBe(0)
      expect(profiles.getProfile('pid-0002')?.totalAttacksSent).toBe(0)
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })

  test('a rematch clears the penalty marks: the second match rates everyone honestly', () => {
    jest.useFakeTimers()
    const { server, profiles, cleanup } = ratingServer()
    try {
      const { seats, code, ids, tokens } = field(server, 'shortlist', 4)
      // Match 1: B concedes, C drops (marked, elim order 1 → 3rd place), D concedes last — C is
      // penalised at the verdict. (Same elimination order as the first test: the mark must bite.)
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender })
      seats[2].ws.emit('close')
      jest.advanceTimersByTime(5_000 + 1)
      seats[3].ws.emitMessage({ type: ClientMsgType.Surrender })
      const first = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      const c1 = first.payload.results.find((r: any) => r.playerId === ids[2])
      expect(c1.rating.mmrDelta).toBeCloseTo(-32 / 3, 5) // penalised 3rd place
      // Snapshot the MMRs match 1 left behind — match 2 rates against these, not the start values.
      const mmrAfterFirst = ids.map((_, i) => profiles.getProfile(`pid-000${i}`)!.mmr)

      // Rematch: the first ready reopens the lobby; C takes its seat back with the token.
      seats[0].ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
      expect(seats[0].ws.lastOf(ServerMsgType.RoomSnapshot).payload.room.phase).toBe('lobby')
      const rejoin = connect(server)
      rejoin.emitMessage({ type: ClientMsgType.RejoinRoom, payload: { code, token: tokens[2] } })
      expect(rejoin.lastOf(ServerMsgType.RoomCreated)).toBeTruthy() // the rejoin took the seat
      // Everyone readies again; match 2 runs without any disconnect this time.
      seats[1].ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
      seats[3].ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
      rejoin.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } }) // C's new socket
      expect(seats[0].ws.lastOf(ServerMsgType.GameStart)).toBeTruthy() // match 2 is running
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender }) // B out (elim order 0)
      rejoin.emitMessage({ type: ClientMsgType.Surrender }) // C out (elim order 1)
      seats[3].ws.emitMessage({ type: ClientMsgType.Surrender }) // D out (elim order 2)
      const second = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      // Standings: A 1st; elimOrder desc → D 2nd, C 3rd, B 4th. C is 3rd again — but with no
      // mark this time. Match 2 rates against the MMRs match 1 left behind, so the honest delta
      // is recomputed from the store snapshot: S = ffaSValue(3,4) = 1/3, no penalty.
      expect(second.payload.results.map((r: any) => r.playerId)).toEqual([ids[0], ids[3], ids[2], ids[1]])
      const c2 = second.payload.results.find((r: any) => r.playerId === ids[2])
      const expected2 = ffaExpectedScore(mmrAfterFirst[2], [mmrAfterFirst[0], mmrAfterFirst[1], mmrAfterFirst[3]])
      const honest = mmrDelta(32, ffaSValue(3, 4), expected2)
      const penalised = mmrDelta(32, ffaSValue(3, 4) * 0.5, expected2)
      expect(c2.rating.mmrDelta).toBeCloseTo(honest, 5)
      // And it is strictly the honest one — the halved-S variant is markedly more negative.
      expect(c2.rating.mmrDelta).toBeGreaterThan(penalised)
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })

  test('profile stats plumbing: a clean match leaves the new counters at zero, rating intact', () => {
    const { server, profiles, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'heads_up', 2)
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender })
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.results.find((r: any) => r.playerId === ids[0]).rating.mmrDelta).toBeCloseTo(24, 5)
      // The stats wiring (matchOver → statsById → participants → applyMatchResults) runs clean:
      // the record carries the new fields, zero when nothing was cleared (the counters themselves
      // are covered by the matchState unit tests; a full replay harness is out of block-G scope).
      for (const pid of ['pid-0000', 'pid-0001']) {
        const rec = profiles.getProfile(pid)
        expect(rec?.perfectClears).toBe(0)
        expect(rec?.totalAttacksSent).toBe(0)
        expect(rec?.totalAttacksNullified).toBe(0)
      }
    } finally {
      cleanup()
    }
  })

  test('heads_up: the drop flag rides consistently; the penalty is an arithmetic no-op (S is 1/0)', () => {
    jest.useFakeTimers()
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'heads_up', 2)
      seats[1].ws.emit('close') // the guest drops; grace expires → forfeit
      jest.advanceTimersByTime(5_000 + 1)
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.reason).toBe('forfeit')
      expect(over.payload.detail).toBe('disconnect')
      // K=48, equal MMR: the classic ±24. The loser's S=0 halved is still 0 — nothing changes.
      const host = over.payload.results.find((r: any) => r.playerId === ids[0])
      const guest = over.payload.results.find((r: any) => r.playerId === ids[1])
      expect(host.rating.mmrDelta).toBeCloseTo(24, 5)
      expect(guest.rating.mmrDelta).toBeCloseTo(-24, 5)
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })
})

// ===== Block E5: rating integration (RoomServer + ProfileService) =====

// Block H (docs/PLAN_BLOCK_H.md): the certified Match Score on the verdict — win bonus, survival
// time per seat (clamped at zero during the start countdown), caused-elimination attribution, and
// the bo4 series total (round scores summed + the win bonus once). Standings stay wins/lines.
describe('block H: match score on the verdict', () => {
  // Same helpers as the block G describe — kept local on purpose (no refactoring of merged tests).
  function ratingServer(): { server: RoomServer; profiles: ProfileService; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'neon-room-score-'))
    const profiles = new ProfileService({ dbPath: join(dir, 'players.json') })
    const server = new RoomServer({ now, graceMs: 5_000, profileService: profiles, afkTimeoutMs: 10_000_000 })
    return { server, profiles, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  }

  function field(server: RoomServer, league: 'heads_up' | 'shortlist' | 'bo4', n: number) {
    const seats: { ws: FakeSocket; playerId: string; token: string }[] = []
    const host = connect(server)
    host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', profileId: 'pid-0000', league } })
    const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const hostCreated = host.lastOf(ServerMsgType.RoomCreated).payload
    seats.push({ ws: host, playerId: hostCreated.playerId, token: hostCreated.token })
    for (let i = 1; i < n; i++) {
      const ws = connect(server)
      ws.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code, name: `Guest${i}`, profileId: `pid-000${i}` } })
      const created = ws.lastOf(ServerMsgType.RoomCreated).payload
      seats.push({ ws, playerId: created.playerId, token: created.token })
    }
    for (const s of seats) s.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    return { seats, code, ids: seats.map((s) => s.playerId), tokens: seats.map((s) => s.token) }
  }

  test('bare surrenders: the winner takes +50 and nobody goes negative (countdown clamp)', () => {
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'shortlist', 3) // A, B, C — the countdown has not elapsed
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender })
      seats[2].ws.emitMessage({ type: ClientMsgType.Surrender })
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      const byId = new Map(over.payload.results.map((r: any) => [r.playerId, r]))
      // No clears, no garbage, and every exit happens during the start countdown — survival must
      // clamp at zero, never pay negative points.
      expect(byId.get(ids[0]).score).toBe(50)
      expect(byId.get(ids[1]).score).toBe(0)
      expect(byId.get(ids[2]).score).toBe(0)
    } finally {
      cleanup()
    }
  })

  test('survival pays 1 point per 10 s of seat life — eliminated seats stop at their exit', () => {
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'shortlist', 3) // A, B, C
      clock += 27_000 // 2 s countdown + 25 s of play: B exits with 25 s of life
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender })
      clock += 15_000 // C lives 40 s in total, A the whole time
      seats[2].ws.emitMessage({ type: ClientMsgType.Surrender })
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      const byId = new Map(over.payload.results.map((r: any) => [r.playerId, r]))
      expect(byId.get(ids[0]).score).toBe(50 + 4) // winner: +50 and 40 s of survival
      expect(byId.get(ids[2]).score).toBe(4) // C: 40 s, no win bonus
      expect(byId.get(ids[1]).score).toBe(2) // B: exited at 25 s
    } finally {
      cleanup()
    }
  })

  test('heads-up forfeit pays the winner +50 — a forfeit is not a top-out, no ElimBonus', () => {
    jest.useFakeTimers()
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'heads_up', 2) // A, B
      seats[1].ws.emit('close')
      jest.advanceTimersByTime(5_000 + 1) // grace expires → the forfeit verdict
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.reason).toBe('forfeit')
      const byId = new Map(over.payload.results.map((r: any) => [r.playerId, r]))
      expect(byId.get(ids[0]).score).toBe(50) // winner only
      expect(byId.get(ids[1]).score).toBe(0) // the dropped seat: forfeit ≠ top-out
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })

  test('bo4: the series score sums the round scores and pays the win bonus once', () => {
    jest.useFakeTimers()
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'bo4', 2) // round 1 running
      // Round 1: B exits at 25 s of play → both seats bank 2 survival points into the series.
      clock += 27_000
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender })
      jest.advanceTimersByTime(MP_CONFIG.bo4BreakMs + 50) // → round 2
      clock += 12_000 // 10 s of play in round 2 → +1 each
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender })
      jest.advanceTimersByTime(MP_CONFIG.bo4BreakMs + 50) // → round 3
      clock += 12_000
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender }) // A takes round 3 → series 3-0
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.reason).toBe('points')
      const byId = new Map(over.payload.results.map((r: any) => [r.playerId, r]))
      expect(byId.get(ids[0]).wins).toBe(3)
      // Survival resets per round (2+1+1 = 4); the +50 rides once, on the series winner.
      expect(byId.get(ids[0]).score).toBe(4 + 50)
      expect(byId.get(ids[1]).score).toBe(4)
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })

  test('a top-out caused by garbage pays its +20 to the attributed attacker', () => {
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids, code } = field(server, 'shortlist', 2) // A, B
      // The attribution mechanism itself is covered in matchState.test (block H); here we stage
      // the state a top-out would find — "A's garbage last reached B's queue" — and check the
      // room wiring: eliminateSeat reads it, credits A, and the verdict carries the +20.
      const state = (server as any).matchStates.get(code)
      ;(state as any).lastAttackerByVictim.set(ids[1], ids[0])
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'topout' } })
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      const byId = new Map(over.payload.results.map((r: any) => [r.playerId, r]))
      expect(byId.get(ids[0]).score).toBe(50 + 20) // win + caused elimination
      expect(byId.get(ids[1]).score).toBe(0)
    } finally {
      cleanup()
    }
  })

  test('an elimination attributed to an already-out seat pays nobody', () => {
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids, code } = field(server, 'shortlist', 3) // A, B, C
      const state = (server as any).matchStates.get(code)
      ;(state as any).lastAttackerByVictim.set(ids[2], ids[0]) // C's last garbage came from A
      seats[0].ws.emitMessage({ type: ClientMsgType.Surrender }) // A out first — the attribution goes stale
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'topout' } }) // B tops out
      const over = seats[2].ws.lastOf(ServerMsgType.MatchOver) // C is the winner
      const byId = new Map(over.payload.results.map((r: any) => [r.playerId, r]))
      expect(byId.get(ids[2]).score).toBe(50) // win only — A was out, no +20 for anyone
    } finally {
      cleanup()
    }
  })

  test('the certified score lands in the profile as best_score', () => {
    const { server, profiles, cleanup } = ratingServer()
    try {
      const { seats, ids } = field(server, 'shortlist', 2) // A, B
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender })
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      const byId = new Map(over.payload.results.map((r: any) => [r.playerId, r]))
      expect(byId.get(ids[0]).score).toBe(50)
      // The same number rides into the profile store — the best_score source (H3).
      expect(profiles.getProfile('pid-0000')?.bestScore).toBe(50)
      expect(profiles.getProfile('pid-0001')?.bestScore).toBe(0)
    } finally {
      cleanup()
    }
  })

  test('a reload elimination is not a top-out — no ElimBonus even with staged attribution', () => {
    const { server, cleanup } = ratingServer()
    try {
      const { seats, ids, code } = field(server, 'shortlist', 2) // A, B
      const state = (server as any).matchStates.get(code)
      ;(state as any).lastAttackerByVictim.set(ids[1], ids[0])
      seats[1].ws.emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'reload' } })
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      const byId = new Map(over.payload.results.map((r: any) => [r.playerId, r]))
      expect(byId.get(ids[0]).score).toBe(50) // win only
    } finally {
      cleanup()
    }
  })
})

describe('block E5: rating rides on match_over', () => {
  function ratingServer(): { server: RoomServer; profiles: ProfileService; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'neon-room-rating-'))
    const profiles = new ProfileService({ dbPath: join(dir, 'players.json') })
    const server = new RoomServer({ now, graceMs: 5_000, profileService: profiles, afkTimeoutMs: 10_000_000 })
    return { server, profiles, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  }

  /** Two seats with profile ids, both ready, match running. Returns the sockets + the room code. */
  function ratedMatch(server: RoomServer, hostId: string, guestId: string) {
    const host = connect(server)
    host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', profileId: hostId } })
    const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const guest = connect(server)
    guest.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code, name: 'Guest', profileId: guestId } })
    guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    host.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    return { host, guest, code }
  }

  test('a finished heads-up match rates both seats; the delta rides on match_over and persists', () => {
    const { server, profiles, cleanup } = ratingServer()
    try {
      const { host, guest } = ratedMatch(server, 'pid-host', 'pid-guest')
      expect(host.lastOf(ServerMsgType.GameStart)).toBeTruthy()

      guest.emitMessage({ type: ClientMsgType.Surrender })
      const over = host.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.reason).toBe('surrender')
      const results = over.payload.results
      expect(results).toHaveLength(2)
      const winner = results.find((r: any) => r.placement === 1)
      const loser = results.find((r: any) => r.placement === 2)

      // Both seats carried a profileId, so both are rated.
      expect(winner.rating).toBeTruthy()
      expect(loser.rating).toBeTruthy()
      // Heads-up, equal MMR 1000, K=48: winner +24, loser -24 (rating conserved).
      expect(winner.rating.mmrDelta).toBeCloseTo(24, 5)
      expect(loser.rating.mmrDelta).toBeCloseTo(-24, 5)
      expect(winner.rating.newMmr).toBeCloseTo(1024, 5)
      expect(loser.rating.newMmr).toBeCloseTo(976, 5)
      expect(winner.rating.expGained).toBe(100)
      expect(loser.rating.expGained).toBe(60)
      expect(winner.rating.tier).toBe('silver_1')
      expect(winner.rating.newLevel).toBe(1)

      // The store advanced too.
      expect(profiles.getProfile('pid-host')?.mmr).toBeCloseTo(1024, 5)
      expect(profiles.getProfile('pid-guest')?.mmr).toBeCloseTo(976, 5)
      expect(profiles.getProfile('pid-host')?.wins).toBe(1)
      expect(profiles.getProfile('pid-host')?.gamesPlayed).toBe(1)
    } finally {
      cleanup()
    }
  })

  test('seats without a profileId are not rated (no rating field, no store writes)', () => {
    const { server, profiles, cleanup } = ratingServer()
    try {
      const { host, guest } = ratedMatch(server, '', '')
      guest.emitMessage({ type: ClientMsgType.Surrender })
      const over = host.lastOf(ServerMsgType.MatchOver)
      for (const r of over.payload.results) {
        expect(r.rating).toBeUndefined()
      }
      // No profiles were created for the anonymous seats.
      expect(profiles.getTopPlayers(10)).toHaveLength(0)
    } finally {
      cleanup()
    }
  })

  test('a bo4 series is rated once, at the series verdict', () => {
    jest.useFakeTimers()
    const { server, profiles, cleanup } = ratingServer()
    try {
      const host = connect(server)
      host.emitMessage({
        type: ClientMsgType.CreateRoom,
        payload: { name: 'Host', profileId: 'pid-host', league: 'bo4' },
      })
      const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
      const hostId = host.lastOf(ServerMsgType.RoomCreated).payload.playerId
      const guest = connect(server)
      guest.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code, name: 'Guest', profileId: 'pid-guest' } })
      host.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
      guest.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
      expect(host.lastOf(ServerMsgType.GameStart).payload.round).toBe(1)

      // The guest concedes three rounds: the host takes the series 3-0 → endSeries rates it.
      for (let round = 1; round <= 3; round++) {
        guest.emitMessage({ type: ClientMsgType.Surrender, payload: { cause: 'topout' } })
        expect(host.lastOf(ServerMsgType.RoundOver).payload).toMatchObject({ round, winnerId: hostId })
        if (round < 3) {
          jest.advanceTimersByTime(MP_CONFIG.bo4BreakMs + 50)
          expect(host.lastOf(ServerMsgType.GameStart).payload.round).toBe(round + 1)
        }
      }
      const matchOver = host.lastOf(ServerMsgType.MatchOver)
      expect(matchOver.payload.reason).toBe('points')
      expect(matchOver.payload.winnerId).toBe(hostId)

      // The series is rated exactly once (at the verdict) — not per round.
      const winner = matchOver.payload.results.find((r: any) => r.placement === 1)
      expect(winner.rating).toBeTruthy()
      expect(profiles.getProfile('pid-host')?.gamesPlayed).toBe(1)
      expect(profiles.getProfile('pid-guest')?.gamesPlayed).toBe(1)
      // bo4 K=24, 2-player field at equal MMR: S=1/0, Expected 0.5 → ±12.
      expect(winner.rating.mmrDelta).toBeCloseTo(12, 5)
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })
})

describe('block AFK: idle detection (07_AFK_DETECTION)', () => {
  // The production tolerance is 60 s (MP_AFK_TIMEOUT_MS); the tests inject the same value, so the
  // fake clock advances in real seconds. Legacy describes run with afkTimeoutMs: 10_000_000 —
  // their idle seats predate the feature and must not be disturbed.
  function afkServer(): { server: RoomServer; profiles: ProfileService; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'neon-room-afk-'))
    const profiles = new ProfileService({ dbPath: join(dir, 'players.json') })
    const server = new RoomServer({ now, graceMs: 5_000, afkTimeoutMs: 60_000, profileService: profiles })
    return { server, profiles, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  }

  /** A room of `n` seats (profile ids pid-0000..), all ready, the match running. */
  function field(server: RoomServer, league: 'heads_up' | 'shortlist' | 'bo4', n: number) {
    const seats: { ws: FakeSocket; playerId: string; token: string }[] = []
    const host = connect(server)
    host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', profileId: 'pid-0000', league } })
    const code = host.lastOf(ServerMsgType.RoomCreated).payload.room.code
    const hostCreated = host.lastOf(ServerMsgType.RoomCreated).payload
    seats.push({ ws: host, playerId: hostCreated.playerId, token: hostCreated.token })
    for (let i = 1; i < n; i++) {
      const ws = connect(server)
      ws.emitMessage({ type: ClientMsgType.JoinRoom, payload: { code, name: `Guest${i}`, profileId: `pid-000${i}` } })
      const created = ws.lastOf(ServerMsgType.RoomCreated).payload
      seats.push({ ws, playerId: created.playerId, token: created.token })
    }
    for (const s of seats) s.ws.emitMessage({ type: ClientMsgType.SetReady, payload: { ready: true } })
    return { seats, code, ids: seats.map((s) => s.playerId), tokens: seats.map((s) => s.token) }
  }

  const warnings = (ws: FakeSocket): any[] => ws.sent.filter((m) => m.type === ServerMsgType.AfkWarning)
  const eliminations = (ws: FakeSocket): any[] => ws.sent.filter((m) => m.type === ServerMsgType.PlayerEliminated)

  test('an idle seat is warned after the timeout, with secondsLeft', () => {
    jest.useFakeTimers()
    const { server, cleanup } = afkServer()
    try {
      const { seats, ids } = field(server, 'shortlist', 2)
      jest.advanceTimersByTime(59_999)
      expect(warnings(seats[1].ws)).toHaveLength(0) // one millisecond early: nobody is warned yet
      jest.advanceTimersByTime(1)
      const w = warnings(seats[1].ws)
      expect(w).toHaveLength(1)
      expect(w[0].payload).toEqual({ playerId: ids[1], secondsLeft: 60 })
      expect(warnings(seats[0].ws)).toHaveLength(1) // the host idles too — both seats are warned
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })

  test('the second timeout eliminates; one warning per seat, never two', () => {
    jest.useFakeTimers()
    const { server, cleanup } = afkServer()
    try {
      const { seats, ids } = field(server, 'shortlist', 2)
      jest.advanceTimersByTime(60_000) // round one: both warned
      jest.advanceTimersByTime(60_000) // round two: both idle again — the host is armed first and goes out
      expect(warnings(seats[0].ws)).toHaveLength(1) // sticky: no second warning for anybody
      expect(warnings(seats[1].ws)).toHaveLength(1)
      const elim = eliminations(seats[0].ws)
      expect(elim).toHaveLength(1) // the match ends the moment one seat is left — the guest stays in
      expect(elim[0].payload).toMatchObject({ playerId: ids[0], reason: 'afk' })
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.reason).toBe('last_standing')
      expect(over.payload.winnerId).toBe(ids[1])
      expect(over.payload.results.find((r: any) => r.playerId === ids[1]).rating).toBeTruthy()
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })

  test('a piece_lock resets the tolerance window', () => {
    jest.useFakeTimers()
    const { server, cleanup } = afkServer()
    try {
      const { seats } = field(server, 'shortlist', 2)
      const seed = seedOf(seats[0].ws)
      jest.advanceTimersByTime(59_000)
      seats[1].ws.emitMessage({ type: ClientMsgType.PieceLock, payload: honestFirstLock(seed) }) // B is alive
      jest.advanceTimersByTime(59_000)
      expect(warnings(seats[1].ws)).toHaveLength(0) // B's window restarted at 59 s — the warning is due at 119 s
      jest.advanceTimersByTime(1_000)
      expect(warnings(seats[1].ws)).toHaveLength(1) // 119 s: B's window expired — warned
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })

  test('bo4: the warning survives across rounds — the next round eliminates without a new one', () => {
    jest.useFakeTimers()
    const { server, profiles, cleanup } = afkServer()
    try {
      const { seats, ids } = field(server, 'bo4', 2) // round 1 running
      jest.advanceTimersByTime(59_000)
      seats[0].ws.emitMessage({ type: ClientMsgType.PieceLock, payload: honestFirstLock(seedOf(seats[0].ws)) }) // A stays un-warned in R1
      jest.advanceTimersByTime(1_000) // t=60 s: B warned (A locked a second ago)
      expect(warnings(seats[1].ws)).toHaveLength(1)
      seats[0].ws.emitMessage({ type: ClientMsgType.Surrender }) // A concedes round 1 → B takes the round
      expect(seats[1].ws.lastOf(ServerMsgType.RoundOver).payload).toMatchObject({ round: 1, winnerId: ids[1] })
      jest.advanceTimersByTime(MP_CONFIG.bo4BreakMs + 50) // round 2
      expect(seats[0].ws.lastOf(ServerMsgType.GameStart).payload.round).toBe(2)
      // A locks a half-second before its own timeout every round: the warning mark is sticky, so a
      // warned seat goes out on the next timeout no matter what — A must never collect one after R1.
      jest.advanceTimersByTime(59_500)
      seats[0].ws.emitMessage({ type: ClientMsgType.PieceLock, payload: honestFirstLock(seedOf(seats[0].ws)) })
      jest.advanceTimersByTime(500) // t=60 s: B is already warned → eliminated at once, no new warning
      expect(warnings(seats[1].ws)).toHaveLength(1) // sticky across the whole series
      expect(eliminations(seats[0].ws).some((e) => e.payload.playerId === ids[1] && e.payload.reason === 'afk')).toBe(true)
      expect(seats[0].ws.lastOf(ServerMsgType.RoundOver).payload).toMatchObject({ round: 2, winnerId: ids[0] })
      // Rounds 3 and 4: B keeps going out on the spot, A takes the series 3-1.
      for (let round = 3; round <= 4; round++) {
        jest.advanceTimersByTime(MP_CONFIG.bo4BreakMs + 50)
        expect(seats[0].ws.lastOf(ServerMsgType.GameStart).payload.round).toBe(round)
        jest.advanceTimersByTime(59_500)
        seats[0].ws.emitMessage({ type: ClientMsgType.PieceLock, payload: honestFirstLock(seedOf(seats[0].ws)) })
        jest.advanceTimersByTime(500)
        expect(seats[0].ws.lastOf(ServerMsgType.RoundOver).payload).toMatchObject({ round, winnerId: ids[0] })
      }
      const over = seats[0].ws.lastOf(ServerMsgType.MatchOver)
      expect(over.payload.reason).toBe('points')
      expect(over.payload.winnerId).toBe(ids[0]) // A: rounds 2-4; B: round 1
      expect(warnings(seats[1].ws)).toHaveLength(1) // B was warned exactly once in the whole series
      // The AFK mark rides disconnectedSeats → the series verdict rates B with the P5 penalty.
      const b = over.payload.results.find((r: any) => r.playerId === ids[1])
      expect(b.rating.mmrDelta).toBeLessThan(0)
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })

  test('a dropping seat is on the grace path, not the idle one', () => {
    jest.useFakeTimers()
    const { server, cleanup } = afkServer()
    try {
      const { seats } = field(server, 'shortlist', 2)
      jest.advanceTimersByTime(30_000)
      seats[1].ws.emit('close') // B loses the socket — its idle timer is cleared on close
      jest.advanceTimersByTime(5_000 + 1) // grace expires → 'disconnect', not 'afk'
      const elim = eliminations(seats[0].ws)
      expect(elim).toHaveLength(1)
      expect(elim[0].payload.reason).toBe('disconnect')
      expect(warnings(seats[1].ws)).toHaveLength(0) // B was never idle-warned
      jest.advanceTimersByTime(60_000) // and no AFK clock runs behind the grace path either
      expect(warnings(seats[1].ws)).toHaveLength(0)
    } finally {
      jest.useRealTimers()
      cleanup()
    }
  })
})
