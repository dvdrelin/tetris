// Block F — the matchmaking ↔ RoomServer integration: queue_join → match_found → confirm → seat
// into a fresh room (auto-ready) → game_start; decline/timeout/disconnect collapse the match and
// the rest requeue with joined_at kept; a manual room entry ends the search. The queue is driven
// exactly like production: Matchmaker.tick() fires onMatchFound, which is the room server's
// handleMatchFound (index.ts wires the same pair).
import { EventEmitter } from 'events'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ClientMsgType, ServerMsgType, MpErrorCode, ServerMessage, START_MMR } from '@neon-tetris/shared'
import { RoomServer, ClientSocket } from '../../src/servers/roomServer'
import { Matchmaker } from '../../src/services/matchmaker'
import { ProfileService } from '../../src/services/profileService'
import { MP_CONFIG } from '../../src/config/mpConfig'

// sanitizeProfileId keeps ≥8 chars of [A-Za-z0-9_-] — the ids below are realistic lengths.
const A = 'alpha-000001'
const B = 'beta-000002'
const C = 'gamma-000003'
const D = 'delta-000004'
const Z = 'zeta-000005'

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

function newWorld(): { server: RoomServer; mm: Matchmaker; profiles: ProfileService; cleanup: () => void } {
  clock = 1_000_000
  const dir = mkdtempSync(join(tmpdir(), 'neon-mm-int-'))
  const profiles = new ProfileService({ dbPath: join(dir, 'players.json') })
  const server = new RoomServer({ now, graceMs: 5_000, matchConfirmMs: 10_000 })
  const mm = new Matchmaker({ now, profileService: profiles, onMatchFound: (p) => server.handleMatchFound(p) })
  server.attachMatchmaker(mm)
  return { server, mm, profiles, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function connect(server: RoomServer): FakeSocket {
  const ws = new FakeSocket()
  server.handleConnection(ws)
  return ws
}

function queueJoin(
  ws: FakeSocket,
  profileId: string,
  opts: { league?: string; targeting?: string; name?: string } = {},
): void {
  ws.emitMessage({
    type: ClientMsgType.QueueJoin,
    payload: { profileId, name: opts.name ?? `P-${profileId.slice(0, 5)}`, ...opts },
  })
}

describe('block F: queue_join', () => {
  test('answers queue_status queued and enqueues the player with the profile rating', () => {
    const { server, mm, cleanup } = newWorld()
    try {
      const ws = connect(server)
      queueJoin(ws, A, { name: 'Alice' })
      expect(ws.lastOf(ServerMsgType.QueueStatus).payload).toEqual({ state: 'queued', waitedSec: 0 })
      expect(mm.queueSize('heads_up')).toBe(1)
      expect(mm.find(A)?.mmr).toBe(START_MMR)
      expect(mm.find(A)?.name).toBe('Alice')
    } finally {
      cleanup()
    }
  })

  test('refuses a missing profileId, an unknown league and a player already in a room', () => {
    const { server, cleanup } = newWorld()
    try {
      const ws = connect(server)
      ws.emitMessage({ type: ClientMsgType.QueueJoin, payload: { name: 'Alice' } })
      expect(ws.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadRequest)
      queueJoin(ws, A, { league: 'random' })
      expect(ws.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadRequest)
      const host = connect(server)
      host.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host' } })
      queueJoin(host, B)
      expect(host.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.BadPhase)
    } finally {
      cleanup()
    }
  })

  test('queue_leave removes the player; queue commands without a queue get not_in_room', () => {
    const { server, mm, cleanup } = newWorld()
    try {
      const ws = connect(server)
      ws.emitMessage({ type: ClientMsgType.QueueLeave })
      expect(ws.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.NotInRoom)
      queueJoin(ws, A)
      ws.emitMessage({ type: ClientMsgType.QueueLeave })
      expect(mm.queueSize('heads_up')).toBe(0)
      const wb = connect(server)
      wb.emitMessage({ type: ClientMsgType.QueueConfirm })
      expect(wb.lastOf(ServerMsgType.Error).payload.code).toBe(MpErrorCode.NotInRoom)
      // A duplicate join on the same live socket is refused (already queued).
      const wc = connect(server)
      queueJoin(wc, Z)
      queueJoin(wc, Z)
      const errs = wc.of(ServerMsgType.Error)
      expect(errs.length).toBeGreaterThan(0)
      expect(errs[errs.length - 1].payload.code).toBe(MpErrorCode.BadPhase)
    } finally {
      cleanup()
    }
  })
})

describe('block F: match_found → confirm → seat', () => {
  test('a formed match sends queue_status found + match_found cards to every participant', () => {
    const { server, mm, cleanup } = newWorld()
    try {
      const wa = connect(server)
      const wb = connect(server)
      queueJoin(wa, A, { name: 'Alice' })
      queueJoin(wb, B, { name: 'Bob' })
      mm.tick()
      for (const ws of [wa, wb]) {
        expect(ws.lastOf(ServerMsgType.QueueStatus).payload.state).toBe('found')
        const found = ws.lastOf(ServerMsgType.MatchFound)
        expect(found.payload.league).toBe('heads_up')
        expect(found.payload.players).toEqual([
          { name: 'Alice', mmr: START_MMR },
          { name: 'Bob', mmr: START_MMR },
        ])
        expect(found.payload.confirmSec).toBe(MP_CONFIG.matchConfirmSec)
      }
      // Both cards carry the same match id — the integrator tracks the popup by it.
      expect(wa.lastOf(ServerMsgType.MatchFound).payload.matchId)
        .toBe(wb.lastOf(ServerMsgType.MatchFound).payload.matchId)
    } finally {
      cleanup()
    }
  })

  test('all confirmed → a room is created: seats auto-ready, first seated is the host, game starts', () => {
    const { server, mm, cleanup } = newWorld()
    try {
      const wa = connect(server)
      const wb = connect(server)
      queueJoin(wa, A, { name: 'Alice' })
      clock += 500
      queueJoin(wb, B, { name: 'Bob' })
      mm.tick()
      wa.emitMessage({ type: ClientMsgType.QueueConfirm })
      wb.emitMessage({ type: ClientMsgType.QueueConfirm })
      expect(server.roomCount).toBe(1)
      for (const ws of [wa, wb]) {
        const created = ws.lastOf(ServerMsgType.RoomCreated)
        expect(created.payload.room.league).toBe('heads_up')
        expect(typeof created.payload.token).toBe('string')
        expect(typeof created.payload.playerId).toBe('string')
        expect(ws.of(ServerMsgType.GameStart)).toHaveLength(1)
      }
      const snap = wa.lastOf(ServerMsgType.RoomSnapshot)
      expect(snap.payload.room.phase).toBe('playing')
      expect(snap.payload.room.players.map((p: any) => [p.name, p.host, p.ready])).toEqual([
        ['Alice', true, true],
        ['Bob', false, true],
      ])
      expect(mm.queueSize('heads_up')).toBe(0)
    } finally {
      cleanup()
    }
  })

  test('the first seated carries the group: shortlist seats 4, its targeting preference becomes the room target', () => {
    const { server, mm, cleanup } = newWorld()
    try {
      const sockets = [A, B, C, D].map((id) => {
        const ws = connect(server)
        queueJoin(ws, id, { league: 'shortlist', ...(id === A ? { targeting: 'random' } : {}) })
        return ws
      })
      mm.tick()
      expect(sockets[0].lastOf(ServerMsgType.MatchFound).payload.players).toHaveLength(4)
      for (const ws of sockets) ws.emitMessage({ type: ClientMsgType.QueueConfirm })
      const snap = sockets[0].lastOf(ServerMsgType.RoomSnapshot)
      expect(snap.payload.room.league).toBe('shortlist')
      expect(snap.payload.room.targeting).toBe('random')
      expect(snap.payload.room.maxPlayers).toBe(4)
      expect(snap.payload.room.players.map((p: any) => p.host)).toEqual([true, false, false, false])
      expect(sockets[0].of(ServerMsgType.GameStart)).toHaveLength(1)
    } finally {
      cleanup()
    }
  })
})

describe('block F: collapse paths (decline / timeout / disconnect / room entry)', () => {
  test('a decline collapses the match: the decliner leaves, the other requeues with the wait kept', () => {
    const { server, mm, cleanup } = newWorld()
    try {
      const wa = connect(server)
      const wb = connect(server)
      queueJoin(wa, A)
      clock += 5_000
      queueJoin(wb, B)
      mm.tick()
      wb.emitMessage({ type: ClientMsgType.QueueDecline })
      expect(mm.find(B)).toBeNull() // the decliner is out of the search
      expect(mm.queueSize('heads_up')).toBe(1)
      const requeued = mm.find(A)
      expect(requeued).not.toBeNull()
      expect(requeued!.joinedAt).toBe(clock - 5_000) // joined_at survived — the wait is not restarted
      expect(wa.lastOf(ServerMsgType.QueueStatus).payload).toEqual({ state: 'queued', waitedSec: 5 })
      // A can immediately find a new match.
      const wc = connect(server)
      queueJoin(wc, C)
      mm.tick()
      expect(wa.lastOf(ServerMsgType.MatchFound)).toBeDefined()
      expect(wc.lastOf(ServerMsgType.MatchFound)).toBeDefined()
      expect(server.roomCount).toBe(0)
    } finally {
      cleanup()
    }
  })

  test('the confirm timeout collapses the match: the unconfirmed leave, the confirmed requeue', () => {
    jest.useFakeTimers()
    try {
      const { server, mm, cleanup } = newWorld()
      try {
        const wa = connect(server)
        const wb = connect(server)
        queueJoin(wa, A)
        queueJoin(wb, B)
        mm.tick()
        wa.emitMessage({ type: ClientMsgType.QueueConfirm }) // A in, B never answers
        jest.advanceTimersByTime(10_000) // the matchConfirmMs window lapses
        expect(mm.find(B)).toBeNull()
        expect(mm.find(A)).not.toBeNull()
        expect(wa.lastOf(ServerMsgType.QueueStatus).payload.state).toBe('queued')
        expect(server.roomCount).toBe(0) // nothing was seated
      } finally {
        cleanup()
      }
    } finally {
      jest.useRealTimers()
    }
  })

  test('a queued socket dropping removes the player; dropping mid-match collapses it', () => {
    const { server, mm, cleanup } = newWorld()
    try {
      const wa = connect(server)
      queueJoin(wa, A)
      wa.close()
      expect(mm.queueSize('heads_up')).toBe(0) // disconnect from the queue = removal (no grace)
      const wb = connect(server)
      const wc = connect(server)
      queueJoin(wb, B)
      queueJoin(wc, C)
      mm.tick()
      expect(wb.lastOf(ServerMsgType.MatchFound)).toBeDefined()
      wb.close()
      expect(mm.find(B)).toBeNull()
      expect(mm.find(C)).not.toBeNull() // C requeues
      expect(wc.lastOf(ServerMsgType.QueueStatus).payload.state).toBe('queued')
      expect(server.roomCount).toBe(0)
    } finally {
      cleanup()
    }
  })

  test('creating a room ends the search — and collapses a pending match for the others', () => {
    const { server, mm, cleanup } = newWorld()
    try {
      const wa = connect(server)
      queueJoin(wa, A)
      wa.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Alice' } })
      expect(wa.lastOf(ServerMsgType.RoomCreated)).toBeDefined()
      expect(mm.queueSize('heads_up')).toBe(0)
      const wb = connect(server)
      const wd = connect(server)
      queueJoin(wb, B)
      queueJoin(wd, D)
      mm.tick()
      expect(wb.lastOf(ServerMsgType.MatchFound)).toBeDefined()
      wb.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Beta' } })
      expect(wb.lastOf(ServerMsgType.RoomCreated)).toBeDefined()
      expect(mm.find(B)).toBeNull() // walked into a room → out of the search
      expect(mm.find(D)).not.toBeNull() // the other requeues
      expect(wd.lastOf(ServerMsgType.QueueStatus).payload.state).toBe('queued')
      expect(server.roomCount).toBe(2) // Alice's room + Beta's room
    } finally {
      cleanup()
    }
  })

  test('a reconnect with the same profileId re-points the socket and keeps the wait', () => {
    const { server, mm, cleanup } = newWorld()
    try {
      const ws1 = connect(server)
      queueJoin(ws1, A, { name: 'Alice' })
      clock += 7_000
      // Half-open socket: the server has not noticed the drop yet (no close event).
      ;(ws1 as unknown as { readyState: number }).readyState = 0
      const ws2 = connect(server)
      queueJoin(ws2, A, { name: 'Alice' })
      expect(ws2.lastOf(ServerMsgType.QueueStatus).payload).toEqual({ state: 'queued', waitedSec: 7 })
      expect(mm.find(A)?.joinedAt).toBe(1_000_000) // the original join — the wait survived
      const wb = connect(server)
      queueJoin(wb, B)
      mm.tick()
      expect(ws2.lastOf(ServerMsgType.MatchFound)).toBeDefined() // the match reaches the new socket
      expect(ws1.of(ServerMsgType.MatchFound)).toHaveLength(0)
    } finally {
      cleanup()
    }
  })
})