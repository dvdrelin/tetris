/**
 * Room server (MP block B): the authoritative room lifecycle over `/ws`.
 *
 * Scope: room codes, the `lobby → playing → over` state machine, ready/start (seed issuing),
 * room chat, surrender, disconnect grace with token rejoin, per-connection message limits.
 * Deliberately NOT here yet (block D): piece_lock replay validation, garbage/attack pipeline,
 * certified match results — `piece_lock` messages are accumulated (sum of linesCleared) so a
 * surrender verdict has *some* counters until the replay certifies them.
 *
 * Design notes:
 *  - sockets are the structural `ClientSocket`: no `ws` types leak into the logic, and the test
 *    suite drives this class with a fake EventEmitter socket — the same code path runs in prod;
 *  - the clock is injected (`now`), timers use setTimeout so Jest fake timers control them;
 *  - the server never trusts client text: names go through `normalizePlayerName`, chat is
 *    control-stripped and length-capped, payloads are shape-checked before use.
 */
import { randomUUID, randomInt } from 'crypto'
import {
  ClientMsgType, ClientMessage, ServerMessage, ServerMsgType, MpErrorCode,
  RoomPhase, RoomSnapshot, ChatMessagePayload, MatchOverReason, MatchOverDetail, MatchResult,
  PlayerMatchRating,
  PieceLockPayload, PieceType, ConnTestPayload, ConnTestAckPayload, ConnTransportStats, MpErrorPayload,
  ClientInfoPayload, PieceTrace, ClientDiagPayload, PIECE_SHAPES, GAME_CONFIG,
  normalizeRoomCode, normalizePlayerName,
  SCORE_PERFECT_CLEAR, SCORE_PER_NULLIFIED_ROW, SCORE_WIN, SCORE_ELIM,
  LeagueType, TargetingMode, RoomListItem, EliminationReason, RoundOverReason, RoomSeriesState,
  SpectatorWelcomePayload, SpectatorBoardState,
} from '@neon-tetris/shared'
import { RateLimiter } from '../middleware/rate-limit'
import { MP_CONFIG } from '../config/mpConfig'
import { MP_BALANCE } from '../config/mpBalance'
import { BOOT_ID, RUNTIME_VERSION } from '../config/runtime'
import { MatchState } from '../services/matchState'
import { MatchLogStore } from '../services/matchLog'
import { ProfileService, ParticipantMatchStats } from '../services/profileService'
import { Matchmaker, MatchProposal } from '../services/matchmaker'

/** Minimal surface of a `ws` WebSocket used by the room logic (readyState 1 = OPEN). */
export interface ClientSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  terminate(): void
  on(event: 'message', cb: (raw: unknown) => void): void
  on(event: 'close', cb: () => void): void
  on(event: 'error', cb: (err: unknown) => void): void
  /**
   * Transport-level counters the `ws` heartbeat maintains on the real socket (the adapter fills
   * them in; the room logic only reads them for `conn_test_ack`).
   */
  transportStats?: ConnTransportStats
}

const WS_OPEN = 1

/** Как часто в лог кладётся полный снимок доски (в отказах — всегда). 10 ≈ 2 снимка на матч. */
const SNAPSHOT_EVERY_LOCKS = 10

interface PlayerSlot {
  id: string
  name: string
  playerIndex: number
  token: string
  ws: ClientSocket | null
  connected: boolean
  ready: boolean
  host: boolean
  graceTimer: ReturnType<typeof setTimeout> | null
  /** Counters accumulated from reported piece_lock messages (certified by the replay in D). */
  reportedLines: number
  /** Which frontend build this seat came from — written into the match log header. */
  client?: ClientInfoPayload
  /** Block E: the seat's persistent anonymous profile id (ratings key on it; untrusted input). */
  profileId?: string
}

interface Room {
  code: string
  phase: RoomPhase
  maxPlayers: number
  /** Index === playerIndex is NOT guaranteed after removals: seats stay stable for seed dealing. */
  players: PlayerSlot[]
  chat: ChatMessagePayload[]
  createdAt: number
  /** Block E: display name (host-set or `Комната <code>`), sanitized like any client text. */
  name: string
  /** Block E: league the room plays under (GDD §3.1). */
  league: LeagueType
  /** Block E: attack targeting (heads-up forces `top`, GDD §1.3). */
  targeting: TargetingMode
  /** Block E: 4-digit password or null. Never leaves the server (only `locked` is exposed). */
  password: string | null
  /** Block E (shortlist/bo4): seats that are out of the running match (cleared on (re)start). */
  eliminated: Set<string>
  /**
   * Block G: seats that lost their connection while the match (or series) was running — grace
   * -expired 'disconnect' and 'reload' eliminations, plus heads-up drops. Rated seats carry the
   * P5 early-exit penalty (S×0.5, floored at -0.2). Cleared at match/series start and on rematch;
   * bo4 marks span the whole series (owner decision 3, docs/PLAN_BLOCK_G.md).
   */
  disconnectedSeats: Set<string>
  /** Block AFK (07_AFK_DETECTION, Q2): seats issued an AFK warning in the running series — sticky
   *  until series start/rematch; the next timeout eliminates the seat (reason 'afk'). */
  afkWarnedSeats: Set<string>
  /** Block AFK: per-seat idle timers of the running round (reset on every accepted piece_lock). */
  afkTimers: Map<string, ReturnType<typeof setTimeout>>
  /** Block G: per-seat bo4 series totals (PC / sent / nullified) — the series is rated once. */
  seriesStats: Map<string, ParticipantMatchStats>
  /** Block E (GDD §3.3): the room is full and the ready-check window has lapsed — host may force. */
  forceStartArmed: boolean
  /** Block E: timer that arms `forceStartArmed`; cleared whenever the room stops being "full+stuck". */
  readyCheckTimer: ReturnType<typeof setTimeout> | null
  /** Block E3 (bo4): the round in progress (1-based); 0 for single-round leagues. */
  round: number
  /** Block E3 (bo4): rounds won per playerId across the series. */
  seriesWins: Map<string, number>
  /** Block E3 (bo4): certified lines summed across rounds, per playerId (the series tie-break). */
  seriesLines: Map<string, number>
  /** Block H (§1.1): survival time per seat in the running round/match (ms) — the SurvivalScore input. */
  aliveMsBySeat: Map<string, number>
  /** Block H (§1.1): top-out eliminations caused per seat in the running round (attribution, decision 2). */
  eliminationsCaused: Map<string, number>
  /** Block H (bo4, decision 3): per-round Match Scores summed across the series; standings stay wins/lines. */
  seriesScores: Map<string, number>
  /** Block E3 (bo4): true while the between-rounds break runs (gameplay is frozen). */
  betweenRounds: boolean
  /** Block E3 (bo4): timer that starts the next round once the break elapses. */
  breakTimer: ReturnType<typeof setTimeout> | null
  /**
   * Block E4 (04_SPECTATOR_MODE.md): sockets watching this room without a seat. Capped per room
   * (`MP_CONFIG.spectatorCap`); they receive the relay stream read-only and send no gameplay/chat.
   */
  spectators: Set<ClientSocket>
  /**
   * Block E4: the running match's start clock + time limit, so a spectator joining mid-match can
   * show the same countdown the players see. Null while the room is not mid-match.
   */
  matchStartAt: number | null
  matchLimitSec: number | null
  /**
   * Block E5 (bo4): when the *series* began (round 1), so the series-length EXP bonus can be
   * measured across all its rounds and breaks. Null for single-round leagues and between series.
   */
  seriesStartAt: number | null
}

/**
 * Block F: a formed match waiting for every participant to confirm (or the window to lapse).
 * The tickets already left the queue when the scan formed them — this record is the pending
 * commitment: everyone confirms → seat into a room; one drops → the rest requeue (wait kept).
 */
interface PendingMatch {
  proposal: MatchProposal
  /** profileIds that confirmed so far. */
  confirmed: Set<string>
  /** Collapse timer for the confirm window (unref); null once fired or cancelled. */
  timer: ReturnType<typeof setTimeout> | null
}

export interface RoomServerOptions {
  now?: () => number
  graceMs?: number
  /** Block AFK (07_AFK_DETECTION): idle tolerance per seat in a running round. Default: MP_CONFIG. */
  afkTimeoutMs?: number
  /** Match-seed source. Injectable so an integration test can replay a known bag; default: uint32 CSPRNG. */
  seed?: () => number
  /** Where the match-by-match JSONL diagnostics go. Default: a disabled store (tests stay silent). */
  matchLog?: MatchLogStore
  /**
   * Block E (GDD §3.3): how long a *full* lobby room may sit with an un-ready player before the
   * host's «Старт в любом случае» unlocks. 0 disables the force-start path. Default: MP_CONFIG.
   */
  readyCheckTimeoutMs?: number
  /**
   * Block E5: the player profile store. When present, every finished match (or bo4 series) rates
   * its seats and the rating delta rides back on `match_over`. Default: null (rating disabled), so
   * unit tests stay silent and a missing store never breaks a match.
   */
  profileService?: ProfileService
  /**
   * Block F: the matchmaking queue. index.ts builds one Matchmaker for the process and attaches
   * it (see `attachMatchmaker`); queue_join/leave/confirm/decline only work with one. Default:
   * null (matchmaking off), so unit tests without a queue stay silent.
   */
  matchmaker?: Matchmaker
  /**
   * Block F: how long a pre-match popup waits for a confirmation before the match collapses
   * (default MP_CONFIG.matchConfirmSec × 1000). Injectable so tests can keep the window short.
   */
  matchConfirmMs?: number
}

export class RoomServer {
  private rooms = new Map<string, Room>()
  private socketToPlayer = new Map<ClientSocket, { code: string; playerId: string }>()
  /** Block E4: spectator socket → room code. Spectators hold no seat, so they live apart from players. */
  private spectatorSockets = new Map<ClientSocket, string>()
  /**
   * Application frames in/out per socket since it connected (with byte totals). Read back in
   * `conn_test_ack` so a player can see what their link actually delivered — the same counters the
   * match logs carry, but live.
   */
  private connCounters = new WeakMap<ClientSocket, { msgsIn: number; msgsOut: number; bytesIn: number; bytesOut: number }>()
  private violations = new Map<ClientSocket, number>()
  private preRoomKeys = new WeakMap<ClientSocket, string>()
  private preRoomSeq = 0
  /** Block D: server-side match simulation per room (verification + garbage scheduler). */
  private matchStates = new Map<string, MatchState>()
  /**
   * Soft resync state per player (playerId): how many resyncs this match already asked for and
   * the forfeit timer armed by the last request. Cleared at match start and at match end.
   */
  private resync = new Map<string, { until: number; timer: ReturnType<typeof setTimeout>; count: number }>()
  private timeLimitTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private msgLimiter: RateLimiter
  private chatLimiter: RateLimiter
  private phraseLimiter: RateLimiter
  private readonly now: () => number
  private readonly graceMs: number
  private readonly seedFn: () => number
  /** Block E: force-start window for a full, stuck lobby (GDD §3.3). 0 disables it. */
  private readonly readyCheckTimeoutMs: number
  /** Per-match JSONL diagnostics (see services/matchLog.ts). */
  private readonly matchLog: MatchLogStore
  /** Block E5: player profile store (rating/EXP). Null disables rating (tests, no store). */
  private readonly profileService: ProfileService | null
  /**
   * Block F: the matchmaking queue (attached after construction by index.ts; null = off). Queue
   * sockets hold no seat, so they live apart from socketToPlayer — the two maps never overlap.
   */
  private matchmaker: Matchmaker | null
  /** Block F: profileId → the queued socket that earned it (match_found delivery, reconnect). */
  private queueSockets = new Map<string, { ws: ClientSocket; client?: ClientInfoPayload }>()
  /** Block F: profileId → the pending match its player is confirming. */
  private pendingMatches = new Map<string, PendingMatch>()
  /** Block F: the pre-match confirmation window (ms). */
  /** Block AFK: the idle tolerance actually in force (injectable so tests run without it). */
  private readonly afkTimeoutMs: number
  private readonly matchConfirmMs: number

  constructor(options: RoomServerOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.graceMs = options.graceMs ?? MP_CONFIG.rejoinGraceMs
    this.afkTimeoutMs = options.afkTimeoutMs ?? MP_CONFIG.afkTimeoutMs
    this.readyCheckTimeoutMs = options.readyCheckTimeoutMs ?? MP_CONFIG.readyCheckTimeoutMs
    this.seedFn = options.seed ?? (() => randomInt(0, 2 ** 32)) // uint32 per GDD §2.2
    this.matchLog = options.matchLog ?? new MatchLogStore({ enabled: false })
    this.profileService = options.profileService ?? null
    this.matchmaker = options.matchmaker ?? null
    this.matchConfirmMs = options.matchConfirmMs ?? MP_CONFIG.matchConfirmSec * 1000
    this.msgLimiter = new RateLimiter({
      windowMs: MP_CONFIG.msgWindowMs,
      max: MP_CONFIG.msgMaxPerWindow,
      now: this.now,
    })
    this.chatLimiter = new RateLimiter({
      // Strict cooldown shape: one chat message per chatCooldownMs window per player.
      windowMs: MP_CONFIG.chatCooldownMs,
      max: 1,
      now: this.now,
    })
    this.phraseLimiter = new RateLimiter({
      // GDD fast_phrase_rate_limit_ms: one preset phrase per player per window.
      windowMs: MP_CONFIG.fastPhraseRateLimitMs,
      max: 1,
      now: this.now,
    })
    // Due-garbage sweep. unref(): it must not hold the event loop open in tests or CLI runs.
    setInterval(() => this.sweepGarbage(), MP_CONFIG.garbageSweepMs).unref()
  }

  // ====== observability (health check) ======

  get roomCount(): number {
    return this.rooms.size
  }

  get connectedPlayerCount(): number {
    let n = 0
    for (const room of this.rooms.values()) {
      for (const p of room.players) if (p.connected) n++
    }
    return n
  }

  /**
   * Block E: the public lobby list (GET /api/mp/rooms). Projection only — no passwords, no player
   * ids, no chat. Oldest room first so the list is stable while players browse it.
   */
  listRooms(league?: LeagueType): RoomListItem[] {
    const rooms = [...this.rooms.values()]
      .filter((r) => !league || r.league === league)
      .sort((a, b) => a.createdAt - b.createdAt)
    return rooms.map((r) => ({
      code: r.code,
      name: r.name,
      league: r.league,
      targeting: r.targeting,
      locked: r.password !== null,
      players: r.players.length,
      maxPlayers: r.maxPlayers,
      phase: r.phase,
      hostName: r.players.find((p) => p.host)?.name ?? r.players[0]?.name ?? '',
      spectators: r.spectators.size,
    }))
  }

  // ====== connection lifecycle ======

  handleConnection(ws: ClientSocket): void {
    ws.on('message', (raw) => this.onMessage(ws, raw))
    ws.on('close', () => this.onSocketClosed(ws))
    ws.on('error', () => this.onSocketClosed(ws))
  }

  private onMessage(ws: ClientSocket, raw: unknown): void {
    const counters = this.counters(ws)
    counters.msgsIn += 1
    counters.bytesIn += Buffer.byteLength(String(raw ?? ''))

    const limitKey = this.limiterKey(ws)
    if (!this.msgLimiter.check(limitKey).allowed) {
      this.violate(ws, { code: MpErrorCode.RateLimited, message: 'Too many messages' })
      return
    }

    let msg: ClientMessage
    try {
      const parsed = JSON.parse(String(raw))
      if (typeof parsed !== 'object' || parsed === null || typeof parsed.type !== 'string') {
        this.violate(ws, { code: MpErrorCode.BadMessage, message: 'Expected a JSON object with a string type' })
        return
      }
      msg = parsed as ClientMessage
    } catch {
      this.violate(ws, { code: MpErrorCode.BadMessage, message: 'Invalid JSON' })
      return
    }

    switch (msg.type) {
      case ClientMsgType.CreateRoom: this.createRoom(ws, msg.payload); break
      case ClientMsgType.JoinRoom: this.joinRoom(ws, msg.payload); break
      case ClientMsgType.RejoinRoom: this.rejoinRoom(ws, msg.payload); break
      case ClientMsgType.SetReady: this.setReady(ws, msg.payload?.ready); break
      case ClientMsgType.LeaveRoom: this.leaveRoom(ws); break
      case ClientMsgType.Chat: this.chat(ws, msg.payload?.text); break
      case ClientMsgType.FastPhrase: this.fastPhrase(ws, msg.payload?.text); break
      case ClientMsgType.Surrender: this.surrender(ws, msg.payload?.cause); break
      case ClientMsgType.PieceLock: this.pieceLock(ws, msg.payload); break
      case ClientMsgType.Ping: this.pong(ws, msg.payload?.clientTs); break
      case ClientMsgType.ConnTest: this.connTest(ws, msg.payload); break
      case ClientMsgType.ForceStart: this.forceStart(ws); break
      case ClientMsgType.SpectateRoom: this.spectateRoom(ws, msg.payload); break
      case ClientMsgType.QueueJoin: this.queueJoin(ws, msg.payload); break
      case ClientMsgType.QueueLeave: this.queueLeave(ws); break
      case ClientMsgType.QueueConfirm: this.queueConfirm(ws); break
      case ClientMsgType.QueueDecline: this.queueDecline(ws); break
      default:
        this.violate(ws, { code: MpErrorCode.BadMessage, message: 'Unknown message type' })
    }
  }

  // ====== room commands ======

  private createRoom(
    ws: ClientSocket,
    payload: {
      name?: string; maxPlayers?: number; client?: ClientInfoPayload;
      roomName?: string; league?: LeagueType; targeting?: TargetingMode; password?: string; profileId?: string;
    } | undefined,
  ): void {
    // Block F: a manual room entry ends the search (and collapses a pending match for the others).
    this.dropFromQueue(ws)
    if (this.findPlayer(ws)) {
      this.sendError(ws, MpErrorCode.BadPhase, 'Leave the current room first')
      return
    }
    // Missing league/targeting default (heads-up / top); a *present* unknown value is rejected.
    const league = payload?.league == null ? 'heads_up' as LeagueType : normalizeLeague(payload.league)
    if (!league) {
      this.sendError(ws, MpErrorCode.BadRequest, 'Unknown league (heads_up | shortlist | bo4)')
      return
    }
    // Heads-up has exactly one opponent, so targeting is forced to `top` (GDD §1.3/§3.1 summary).
    const targeting = league === 'heads_up'
      ? 'top' as TargetingMode
      : payload?.targeting == null ? 'top' as TargetingMode : normalizeTargeting(payload.targeting)
    if (!targeting) {
      this.sendError(ws, MpErrorCode.BadRequest, 'Unknown targeting mode (top | all | random)')
      return
    }
    if (payload?.password !== undefined && payload.password !== null && payload.password !== '') {
      if (!isRoomPassword(payload.password)) {
        this.sendError(ws, MpErrorCode.BadRequest, 'Password must be 4 digits')
        return
      }
    }
    const name = normalizePlayerName(payload?.name)
    // Per-league defaults: shortlist and bo4 are the 4-player rooms (GDD §3.1; bo4 also runs 1v1),
    // everything else is 1v1. A bo4 room still starts from the 2-player minimum.
    const defaultMax = league === 'shortlist' || league === 'bo4' ? 4 : MP_CONFIG.defaultMaxPlayers
    const maxPlayers = clampInt(payload?.maxPlayers, defaultMax, 2, MP_CONFIG.maxPlayersCap)
    const code = this.generateCode()
    const room: Room = {
      code, phase: 'lobby', maxPlayers, players: [], chat: [], createdAt: this.now(),
      name: normalizeRoomName(payload?.roomName) || `Комната ${code}`,
      league,
      targeting,
      password: payload?.password ? String(payload.password) : null,
      eliminated: new Set(),
      disconnectedSeats: new Set(),
      afkWarnedSeats: new Set(),
      afkTimers: new Map(),
      seriesStats: new Map(),
      forceStartArmed: false,
      readyCheckTimer: null,
      round: 0,
      seriesWins: new Map(),
      seriesLines: new Map(),
      aliveMsBySeat: new Map(),
      eliminationsCaused: new Map(),
      seriesScores: new Map(),
      betweenRounds: false,
      breakTimer: null,
      spectators: new Set(),
      matchStartAt: null,
      matchLimitSec: null,
      seriesStartAt: null,
    }
    const slot = this.addPlayer(room, ws, name, true, this.clientStamp(payload?.client), sanitizeProfileId(payload?.profileId))
    this.rooms.set(code, room)
    this.send(ws, {
      type: ServerMsgType.RoomCreated,
      payload: { room: this.snapshot(room), token: slot.token, playerId: slot.id },
    })
  }

  private joinRoom(
    ws: ClientSocket,
    payload: { code?: string; name?: string; client?: ClientInfoPayload; password?: string; profileId?: string } | undefined,
  ): void {
    // Block F: joining a room ends the search (like createRoom above).
    this.dropFromQueue(ws)
    if (this.findPlayer(ws)) {
      this.sendError(ws, MpErrorCode.BadPhase, 'Leave the current room first')
      return
    }
    const code = normalizeRoomCode(payload?.code)
    const room = code ? this.rooms.get(code) : undefined
    if (!room) {
      this.sendError(ws, MpErrorCode.RoomNotFound, 'No room with this code')
      return
    }
    // Block E: a locked room admits only the right password. The password itself never travels in
    // snapshots — the list and the roster only say `locked: true`.
    if (room.password && room.password !== payload?.password) {
      this.sendError(ws, MpErrorCode.RoomLocked, 'Комната защищена паролем')
      return
    }
    // Joining is open in the lobby *and* in the `over` phase. A player whose match ended on a
    // technical forfeit has his seat removed and his socket terminated, so before this the room was
    // closed to him until the host pressed «Готов» — the loser's only way back was to build a new
    // room (that is the PRA4 dead end). In `over` a joiner takes a free seat, sees the results and
    // can press «Готов» himself: `setReady` reopens the lobby for everyone.
    if (room.phase === 'playing') {
      this.sendError(ws, MpErrorCode.BadPhase, 'The match is already running')
      return
    }
    if (room.players.length >= room.maxPlayers) {
      this.sendError(ws, MpErrorCode.RoomFull, 'Room is full')
      return
    }
    const slot = this.addPlayer(room, ws, normalizePlayerName(payload?.name), false, this.clientStamp(payload?.client), sanitizeProfileId(payload?.profileId))
    this.send(ws, {
      type: ServerMsgType.RoomCreated, // joiner gets the same envelope: room + personal token
      payload: { room: this.snapshot(room), token: slot.token, playerId: slot.id },
    })
    this.broadcast(room, ws, { type: ServerMsgType.PlayerJoined, payload: { player: this.ref(slot) } })
    this.broadcastSnapshot(room)
    // Block E (GDD §3.3): a full room whose someone-hasn't-readied state outlives the window
    // unlocks the host's «Старт в любом случае».
    this.updateReadyCheck(room)
  }

  /**
   * Block E4 (04_SPECTATOR_MODE.md): watch a room without taking a seat. Spectators pass the same
   * password gate as players, hold no slot, send no gameplay and no chat, and the room caps how many
   * may watch at once (a DoS guard). They receive the relay stream read-only via `broadcast`.
   */
  private spectateRoom(
    ws: ClientSocket,
    payload: { code?: string; name?: string; password?: string; client?: ClientInfoPayload } | undefined,
  ): void {
    // Block F: watching a room ends the search too — a spectator is not looking for a match.
    this.dropFromQueue(ws)
    if (this.findPlayer(ws)) {
      this.sendError(ws, MpErrorCode.BadPhase, 'Leave the current room first')
      return
    }
    if (this.spectatorSockets.has(ws)) {
      this.sendError(ws, MpErrorCode.BadPhase, 'Already spectating a room')
      return
    }
    const code = normalizeRoomCode(payload?.code)
    const room = code ? this.rooms.get(code) : undefined
    if (!room) {
      this.sendError(ws, MpErrorCode.RoomNotFound, 'No room with this code')
      return
    }
    // The password gate is the same as joining: a locked room admits only the right password, and
    // the password itself never travels back to the client (the list only says `locked`).
    if (room.password && room.password !== payload?.password) {
      this.sendError(ws, MpErrorCode.RoomLocked, 'Комната защищена паролем')
      return
    }
    if (room.spectators.size >= MP_CONFIG.spectatorCap) {
      this.sendError(ws, MpErrorCode.RoomFull, 'В комнате нет свободных мест для зрителей')
      return
    }
    room.spectators.add(ws)
    this.spectatorSockets.set(ws, room.code)
    this.matchLog.event(room.code, 'spectator_joined', undefined, {
      name: normalizePlayerName(payload?.name),
      spectators: room.spectators.size,
    })
    this.send(ws, { type: ServerMsgType.SpectatorWelcome, payload: this.spectatorWelcome(room) })
    this.broadcastSnapshot(room) // the players' «👁 N» counter ticks up
  }

  /** Block E4: the one-shot state a joining spectator needs — room, live boards, match clock, series. */
  private spectatorWelcome(room: Room): SpectatorWelcomePayload {
    const state = this.matchStates.get(room.code)
    // The seed is deliberately NOT here: a spectator renders from board state + the relay stream, so
    // there is no piece sequence to spoof with (04_SPECTATOR_MODE.md §4 «Стрим-режим»). During a bo4
    // break no round is running, so the clock is null (the boards stay frozen at the last round's end).
    const match = room.phase === 'playing' && !room.betweenRounds && room.matchStartAt !== null && room.matchLimitSec !== null
      ? {
          startTime: room.matchStartAt,
          timeLimitSec: room.matchLimitSec,
          league: room.league,
          ...(room.league === 'bo4' && room.round > 0 ? { round: room.round } : {}),
        }
      : null
    const boards: SpectatorBoardState[] = room.players.map((p) => ({
      playerId: p.id,
      board: state?.boardGrid(p.id) ?? [],
      linesCleared: state?.certifiedLines(p.id) ?? p.reportedLines,
      eliminated: room.eliminated.has(p.id),
    }))
    return {
      room: this.snapshot(room),
      match,
      boards,
      series: room.league === 'bo4' && room.round > 0
        ? {
            round: room.round,
            wins: this.seriesWinsMap(room),
            lines: this.seriesLinesMap(room),
            winsNeeded: MP_CONFIG.bo4WinsNeeded,
            maxRounds: MP_CONFIG.bo4MaxRounds,
          }
        : null,
    }
  }

  private rejoinRoom(ws: ClientSocket, payload: { code?: string; token?: string; client?: ClientInfoPayload } | undefined): void {
    if (this.findPlayer(ws)) {
      this.sendError(ws, MpErrorCode.BadPhase, 'Leave the current room first')
      return
    }
    const code = normalizeRoomCode(payload?.code)
    const room = code ? this.rooms.get(code) : undefined
    const slot = room?.players.find((p) => p.token === payload?.token)
    if (!room || !slot) {
      this.sendError(ws, MpErrorCode.BadToken, 'Rejoin token is not valid for this room')
      return
    }
    if (slot.graceTimer) {
      clearTimeout(slot.graceTimer)
      slot.graceTimer = null
    }
    if (slot.ws && slot.ws !== ws) {
      // A live socket already owns this seat: the stale one loses (double connection or hijack try).
      this.socketToPlayer.delete(slot.ws)
      try { slot.ws.terminate() } catch { /* already gone */ }
    }
    const clientPrev = slot.client?.app ?? null
    const stamped = this.clientStamp(payload?.client)
    if (stamped) slot.client = stamped
    slot.ws = ws
    slot.connected = true
    this.armAfkTimer(room, slot) // block AFK: a rejoined seat gets a fresh tolerance
    this.socketToPlayer.set(ws, { code: room.code, playerId: slot.id })
    slot.token = randomUUID() // rotate: the old token never works twice
    this.send(ws, {
      type: ServerMsgType.RoomCreated,
      payload: { room: this.snapshot(room), token: slot.token, playerId: slot.id },
    })
    this.broadcastSnapshot(room)
    // Возврат места — обязательно с билдом клиента: «этот ход пришёл из вкладки со старым фронтом»
    // раньше было чем предположить, но не чем ответить.
    this.matchLog.event(room.code, 'seat_rejoined', slot.id, {
      phase: room.phase,
      client: slot.client?.app ?? null,
      clientPrev,
    })
    // Mid-match rejoin: hand over everything the server scheduled against this player while
    // the socket was down — the client reschedules past applyAt arrivals as immediate.
    if (room.phase === 'playing') {
      const state = this.matchStates.get(room.code)
      const arrivals = state ? state.claimAllArrivals(slot.id) : []
      this.matchLog.event(room.code, 'rejoin', slot.id, {
        phase: room.phase,
        pendingGarbage: arrivals.map((a) => ({ applyAt: a.applyAt, rows: a.rows.length, content: a.rows })),
      })
      if (arrivals.length) this.send(ws, { type: ServerMsgType.GarbageArrive, payload: { arrivals } })
    } else {
      this.matchLog.event(room.code, 'rejoin', slot.id, { phase: room.phase })
    }
  }

  private setReady(ws: ClientSocket, ready: unknown): void {
    const ctx = this.requirePlayer(ws)
    if (!ctx) return
    const { room, slot } = ctx
    if (typeof ready !== 'boolean') {
      this.sendError(ws, MpErrorCode.BadRequest, 'ready must be a boolean')
      return
    }
    if (room.phase === 'over') {
      // Rematch flow: the first ready after a match reopens the lobby for everyone.
      this.reopenLobby(room)
    }
    if (room.phase !== 'lobby') {
      this.sendError(ws, MpErrorCode.BadPhase, 'Ready is only possible in the lobby')
      return
    }
    slot.ready = ready
    this.broadcastSnapshot(room)
    this.maybeStart(room)
    // Block E: readying up can defuse the force-start window (everyone ready → nothing to force).
    this.updateReadyCheck(room)
  }

  /**
   * Block E (GDD §3.3): the host starts anyway once the room has been full for the ready-check
   * window with somebody still un-ready. Readiness is waived; connectivity is not — a seat with a
   * dead socket cannot play, and the grace/rejoin flow owns that case instead.
   */
  private forceStart(ws: ClientSocket): void {
    const ctx = this.requirePlayer(ws)
    if (!ctx) return
    const { room, slot } = ctx
    if (room.phase !== 'lobby') {
      this.sendError(ws, MpErrorCode.BadPhase, 'Force start is only possible in the lobby')
      return
    }
    if (!slot.host) {
      this.sendError(ws, MpErrorCode.BadRequest, 'Только хост может запустить матч принудительно')
      return
    }
    if (!room.forceStartArmed) {
      this.sendError(ws, MpErrorCode.BadPhase, 'Принудительный старт откроется, когда комната заполнится и кто-то не нажмёт «Готов»')
      return
    }
    if (!this.maybeStart(room, true)) {
      this.sendError(ws, MpErrorCode.BadPhase, 'Не всех игроков удалось запустить — дождитесь переподключения')
    }
  }

  private leaveRoom(ws: ClientSocket): void {
    // Block E4: a spectator leaving is not a player action — just drop the watch connection (the
    // room keeps running; the «👁 N» counter goes back down).
    const specCode = this.spectatorSockets.get(ws)
    if (specCode) {
      this.spectatorSockets.delete(ws)
      const room = this.rooms.get(specCode)
      if (room) {
        room.spectators.delete(ws)
        this.matchLog.event(room.code, 'spectator_left', undefined, { spectators: room.spectators.size })
        this.broadcastSnapshot(room)
      }
      return
    }
    const ctx = this.requirePlayer(ws)
    if (!ctx) return
    const { room, slot } = ctx
    this.matchLog.event(room.code, 'leave_room', slot.id, {
      seat: slot.playerIndex,
      name: slot.name,
      phase: room.phase,
    })
    this.socketToPlayer.delete(ws)
    if (room.phase === 'playing') {
      // Walking out mid-match is a forfeit (same verdict as surrender, different reason).
      slot.connected = false
      slot.ws = null
      if (room.league !== 'heads_up') {
        // Block E (GDD §3.2): in an FFA the walk-out eliminates the seat — the match continues
        // without it, and the seat stays in the roster for the final standings.
        this.eliminateSeat(room, slot, 'left')
        return
      }
      this.matchOver(room, 'forfeit', this.firstOtherPlayer(room, slot), 'left_room')
      this.finalizeDisconnect(room, slot, 'left')
    } else {
      this.removePlayer(room, slot, 'left')
    }
  }

  private surrender(ws: ClientSocket, cause: unknown): void {
    const ctx = this.requirePlayer(ws)
    if (!ctx) return
    const { room, slot } = ctx
    if (room.phase !== 'playing') {
      this.sendError(ws, MpErrorCode.BadPhase, 'There is no running match to surrender')
      return
    }
    // The cause is not decoration: 'topout' means the stack killed this player (the other seat
    // did not win a mind game, it simply outlived an accident), 'reload' means the board state
    // was lost with the page, and only a bare surrender is a concession.
    const reason: MatchOverReason =
      cause === 'topout' ? 'topout' : cause === 'reload' ? 'forfeit' : 'surrender'
    const detail: MatchOverDetail =
      cause === 'topout' ? 'topout' : cause === 'reload' ? 'reload' : 'surrender_button'
    // What the client *claims* happened (button / topout / reload) is logged verbatim: when a
    // player says "nobody reloaded anything", this line plus socket_closed shows the truth.
    this.matchLog.event(room.code, 'surrender', slot.id, {
      claimedCause: typeof cause === 'string' ? cause : 'button',
      reason,
      detail,
    })
    if (room.league !== 'heads_up') {
      // Block E (GDD §3.2): in an FFA a surrender — or a stack that reached the top, or a board
      // lost to a reload — takes the seat out of the running match. The others keep playing; the
      // verdict comes from `eliminateSeat` (last seat standing), not from a 1v1 forfeit.
      const elimination: EliminationReason =
        cause === 'topout' ? 'topout' : cause === 'reload' ? 'reload' : 'surrender'
      this.eliminateSeat(room, slot, elimination)
      return
    }
    this.matchOver(room, reason, this.firstOtherPlayer(room, slot), detail)
  }

  private chat(ws: ClientSocket, text: unknown): void {
    const ctx = this.requirePlayer(ws)
    if (!ctx) return
    const { room, slot } = ctx
    if (room.phase === 'playing') {
      this.sendError(ws, MpErrorCode.BadPhase, 'Room chat is disabled during the match')
      return
    }
    if (typeof text !== 'string') {
      this.sendError(ws, MpErrorCode.BadRequest, 'Chat text must be a string')
      return
    }
    const clean = text.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MP_CONFIG.chatMaxLen)
    if (!clean) return
    if (!this.chatLimiter.check(slot.id).allowed) {
      this.sendError(ws, MpErrorCode.RateLimited, 'Chat is on cooldown')
      return
    }
    const msg: ChatMessagePayload = { playerId: slot.id, name: slot.name, text: clean, ts: this.now() }
    room.chat.push(msg)
    if (room.chat.length > MP_CONFIG.chatHistorySize) room.chat.splice(0, room.chat.length - MP_CONFIG.chatHistorySize)
    this.broadcast(room, null, { type: ServerMsgType.ChatMessage, payload: msg })
  }

  /**
   * Fast phrases (GDD room.fast_phrase): one-tap sportsmanship during a match. Room chat stays
   * lobby-only by design, so this is a separate ephemeral channel — sanitized, hard rate-limited
   * (fastPhraseRateLimitMs per player), and never stored in chat history.
   */
  private fastPhrase(ws: ClientSocket, text: unknown): void {
    const ctx = this.requirePlayer(ws)
    if (!ctx) return
    const { room, slot } = ctx
    if (typeof text !== 'string') {
      this.sendError(ws, MpErrorCode.BadRequest, 'Phrase text must be a string')
      return
    }
    const clean = text.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MP_CONFIG.fastPhraseMaxLen)
    if (!clean) return
    if (!this.phraseLimiter.check(slot.id).allowed) {
      this.sendError(ws, MpErrorCode.RateLimited, 'Fast phrases are on cooldown')
      return
    }
    this.broadcast(room, null, {
      type: ServerMsgType.FastPhrase,
      payload: { playerId: slot.id, name: slot.name, text: clean, ts: this.now() },
    })
  }

  /**
   * piece_lock handling (block D): the server replays the lock through the room's MatchState
   * *before* anyone else sees it — a report that fails verification (bag order, overlap,
   * support, fake clear count, step gap) ends the match per the GDD anticheat rule
   * (disconnect_on_mismatch). Verified locks are relayed (sanitized) to the opponents and
   * schedule garbage against them inside MatchState.
   */
  private pieceLock(ws: ClientSocket, payload: Partial<PieceLockPayload> | undefined): void {
    const ctx = this.requirePlayer(ws)
    if (!ctx) return
    const { room, slot } = ctx
    if (room.phase !== 'playing') {
      this.sendError(ws, MpErrorCode.BadPhase, 'No match is running')
      return
    }
    // Block E3 (bo4): between rounds no board is running — a stale frame is dropped silently.
    if (room.betweenRounds) return
    // Block E: reports from a seat that is already out are dropped silently — its engine is dead,
    // any frame arriving now is stale (a dropped socket, a racing tab).
    const existing = this.matchStates.get(room.code)
    if (existing?.isEliminated(slot.id)) {
      this.matchLog.event(room.code, 'lock_from_eliminated', slot.id, { step: payload?.globalStep ?? null })
      return
    }
    const { lock, problem } = sanitizeLock(payload)
    if (!lock) {
      const detail = problem ? `${problem.field}=${problem.value}${problem.step !== undefined ? ` (шаг ${problem.step})` : ''}` : 'нет тела'
      // The raw frame goes to the match log next to the reason: this is the only place where an
      // unparseable report can be told apart from a lost one, and it is what the next replay of a
      // "mystery forfeit" is read from.
      const brokenState = this.matchStates.get(room.code)
      this.matchLog.event(room.code, 'malformed_lock', slot.id, {
        ...(problem ?? {}),
        raw: payload === undefined ? 'нет тела' : JSON.stringify(payload).slice(0, 600),
        // Доска на момент сломанного отчёта: по ней видно, разошёлся ли реплей ещё до этого кадра
        // (тогда кадр — следствие, а не причина).
        ...(brokenState ? { digest: brokenState.boardDigest(slot.id), snapshot: brokenState.boardSnapshot(slot.id) } : {}),
      })
      this.violate(ws, {
        code: MpErrorCode.BadRequest,
        message: `Malformed piece_lock payload: ${detail}${problem?.hint ? ` — ${problem.hint}` : ''}`,
        ...(problem ?? {}),
      })
      return
    }
    const state = this.matchStates.get(room.code)
    this.resetAfkTimer(room, slot.id) // block AFK: a well-formed lock proves the seat is alive
    let appliedGarbage: number[][][] = []
    if (state) {
      const verdict = state.applyLock(slot.id, lock)
      // The lock and the verdict the replay produced travel together — this line *is* the evidence
      // for "why was this legal move rejected", and the input for an offline replay of the match.
      // `digest` (board fingerprint after this lock) is what localizes the first divergence without
      // reading every line; the full `snapshot` is written on a rejection and every Nth lock, so a
      // divergence has a board to compare against right where it starts.
      const rejected = !verdict.accepted
      const extra = (payload ?? {}) as { trace?: PieceTrace; diag?: ClientDiagPayload; held?: string | null; sentAt?: number }
      // Задержка в одну сторону: наши часы минус клиентская метка минус его же оценка смещения.
      const clockGuess = typeof extra.diag?.clockOffsetMs === 'number' ? extra.diag.clockOffsetMs : 0
      const oneWayMs = typeof extra.sentAt === 'number' ? Math.round(this.now() - (extra.sentAt + clockGuess)) : undefined
      this.matchLog.event(room.code, 'piece_lock', slot.id, {
        lock,
        accepted: verdict.accepted,
        digest: state.boardDigest(slot.id),
        ...(rejected || lock.globalStep % SNAPSHOT_EVERY_LOCKS === 0 ? { snapshot: state.boardSnapshot(slot.id) } : {}),
        // След фигуры и самочувствие клиента: не влияют на правила, но объясняют, как кадр получился
        // именно таким (каким киком доехал до стены, сколько ходов было в кольце перевыдачи).
        ...(extra.trace ? { trace: extra.trace } : {}),
        ...(extra.diag ? { diag: extra.diag } : {}),
        ...(typeof extra.held !== 'undefined' ? { held: extra.held } : {}),
        ...(oneWayMs !== undefined ? { oneWayMs } : {}),
        ...(verdict.accepted ? {} : { violation: verdict.violation }),
      })
      // Зеркало хола: наше и клиентское. Расхождение — почти всегда наша ошибка в букинге
      // `holdExtra`, и молчать о ней нельзя: ломается учёт колоды, а за ним и все вердикты реплея.
      const mirror = state.holdMirror(slot.id)
      if (mirror && typeof extra.held !== 'undefined' && (extra.held ?? null) !== mirror.held) {
        this.matchLog.event(room.code, 'hold_desync', slot.id, {
          step: lock.globalStep,
          client: extra.held ?? null,
          server: mirror.held,
          spawned: mirror.spawned,
        })
      }
      // What the server actually generated against the opponents (and what it ate with counteract):
      // without these lines a replay regenerates garbage from its own RNG stream and drifts, which
      // later reads as "the player lied" — the 5QBH post-mortem.
      for (const s of verdict.accepted ? verdict.scheduled : []) {
        this.matchLog.event(room.code, 'garbage_scheduled', slot.id, { victimId: s.victimId, applyAt: s.applyAt, rows: s.rows })
      }
      for (const c of verdict.accepted ? verdict.cancelled : []) {
        this.matchLog.event(room.code, 'garbage_cancelled', slot.id, { by: c.by, count: c.count, ...(c.rows ? { rows: c.rows } : {}) })
      }
      if (!verdict.accepted) {
        // A forward step gap is a lost report, not a cheat: give the client a chance to
        // retransmit the missing locks (it keeps a ring buffer of them) before the verdict.
        if (verdict.gap && this.requestResync(room, slot, ws, verdict.gap)) return
        console.warn(`[mp] piece_lock violation room=${room.code} player=${slot.name}: ${verdict.violation}`)
        this.sendError(ws, MpErrorCode.InvalidMove, 'Ход отклонён сервером')
        // The verdict travels before the socket dies: a player thrown out of a live match must
        // learn *why* it ended (match_over is what stops their engine and shows the result),
        // not sit in front of a frozen board.
        if (room.league !== 'heads_up') {
          // Block E (GDD §3.2 + anticheat): in an FFA a rejected report takes the seat out —
          // the survivors keep playing. The socket still dies: a seat whose replay desynced is done.
          this.eliminateSeat(room, slot, 'invalid_move')
          this.onSocketClosed(ws)
          try { ws.terminate() } catch { /* already gone */ }
          return
        }
        this.matchOver(room, 'forfeit', this.firstOtherPlayer(room, slot), 'invalid_move')
        this.onSocketClosed(ws)
        this.finalizeDisconnect(room, slot, 'disconnect_timeout')
        try { ws.terminate() } catch { /* already gone */ }
        return
      }
      appliedGarbage = verdict.appliedGarbage
    }
    slot.reportedLines += lock.linesCleared
    // Rows first, then the piece placed on top of them — the shadow board replays in that order.
    if (appliedGarbage.length) {
      this.broadcast(room, ws, {
        type: ServerMsgType.GarbageApplied,
        payload: { playerId: slot.id, groups: appliedGarbage },
      })
    }
    this.broadcast(room, ws, {
      type: ServerMsgType.PieceLockedRelay,
      payload: { playerId: slot.id, lock },
    })
  }

  /**
   * Ask a client whose step counter ran ahead of the server's replay to retransmit the missing
   * locks instead of ending the match as a cheat (the live EX8H case). Returns true when the
   * soft path was taken — the offending lock is simply left unapplied, the client will resend it
   * in order. The forfeit fires only if the retransmission does not restore the sequence in time.
   */
  private requestResync(room: Room, slot: PlayerSlot, ws: ClientSocket, gap: { expectedStep: number; gotStep: number }): boolean {
    const pending = this.resync.get(slot.id)
    if (pending && this.now() <= pending.until) {
      // Already waiting for the retransmission: later out-of-order reports add nothing to log.
      this.matchLog.event(room.code, 'resync_waiting', slot.id, gap)
      return true
    }
    const count = pending?.count ?? 0
    if (count >= MP_CONFIG.resyncMaxPerMatch) return false // patience used up → hard verdict

    const deadline = this.now() + MP_CONFIG.resyncGraceMs
    this.matchLog.event(room.code, 'resync_requested', slot.id, {
      ...gap,
      attempt: count + 1,
      deadline,
      digest: this.matchStates.get(room.code)?.boardDigest(slot.id),
      transport: ws.transportStats ?? null,
      // Сколько всего кадров сервер от этого клиента уже принял: по нему видно, что пропущенный отчёт
      // — это потеря в пути, а не «клиент его не отправлял».
      framesIn: this.counters(ws).msgsIn,
    })
    this.send(ws, { type: ServerMsgType.ResyncRequest, payload: { ...gap, deadline } })
    const timer = setTimeout(() => {
      this.resync.delete(slot.id)
      if (room.phase !== 'playing') return
      const state = this.matchStates.get(room.code)
      if (state && state.stepsFor(slot.id) >= gap.gotStep) return // the client caught up in time
      this.matchLog.event(room.code, 'resync_failed', slot.id, { ...gap })
      console.warn(`[mp] resync failed room=${room.code} player=${slot.name}: expected ${gap.expectedStep}, got ${gap.gotStep}`)
      this.sendError(ws, MpErrorCode.InvalidMove, 'Ход отклонён сервером')
      this.matchOver(room, 'forfeit', this.firstOtherPlayer(room, slot), 'invalid_move')
      this.onSocketClosed(ws)
      this.finalizeDisconnect(room, slot, 'disconnect_timeout')
      try { ws.terminate() } catch { /* already gone */ }
    }, MP_CONFIG.resyncGraceMs)
    timer.unref?.()
    this.resync.set(slot.id, { until: deadline, timer, count: count + 1 })
    return true
  }

  private clearResync(room: Room): void {
    for (const p of room.players) {
      const entry = this.resync.get(p.id)
      if (!entry) continue
      clearTimeout(entry.timer)
      this.resync.delete(p.id)
    }
  }

  /**
   * One frame of the room-side link test (`conn_test`): ack it with everything the server knows
   * about this connection — app frames in/out with bytes, plus the `ws` heartbeat's ping counters.
   * The client measures RTT per frame and counts the frames that never come back.
   */
  private connTest(ws: ClientSocket, payload: ConnTestPayload | undefined): void {
    const c = this.counters(ws)
    const ctx = this.socketToPlayer.get(ws)
    const ack: ConnTestAckPayload = {
      seq: typeof payload?.seq === 'number' ? payload.seq : 0,
      clientTs: typeof payload?.clientTs === 'number' ? payload.clientTs : 0,
      serverTs: this.now(),
      playerId: ctx?.playerId ?? null,
      msgsIn: c.msgsIn,
      msgsOut: c.msgsOut,
      bytesIn: c.bytesIn,
      bytesOut: c.bytesOut,
      transport: ws.transportStats ?? { pingsSent: 0, pingsLost: 0, lastPongRttMs: null },
    }
    this.send(ws, { type: ServerMsgType.ConnTestAck, payload: ack })
    // Тест канала живёт только в памяти сокета, а через минуту его уже не восстановить. Пишем в лог
    // матча (реже, чем кадры): «линия была кривая в этот момент» должно читаться по факту.
    if (ctx && (ack.seq === 0 || ack.seq % 4 === 0)) {
      this.matchLog.event(ctx.code, 'conn_test', ctx.playerId, {
        seq: ack.seq,
        msgsIn: ack.msgsIn,
        msgsOut: ack.msgsOut,
        bytesIn: ack.bytesIn,
        bytesOut: ack.bytesOut,
        transport: ack.transport,
      })
    }
  }

  private counters(ws: ClientSocket): { msgsIn: number; msgsOut: number; bytesIn: number; bytesOut: number } {
    let c = this.connCounters.get(ws)
    if (!c) {
      c = { msgsIn: 0, msgsOut: 0, bytesIn: 0, bytesOut: 0 }
      this.connCounters.set(ws, c)
    }
    return c
  }

  private pong(ws: ClientSocket, clientTs: unknown): void {
    this.send(ws, {
      type: ServerMsgType.Pong,
      payload: {
        clientTs: typeof clientTs === 'number' ? clientTs : undefined,
        serverTs: this.now(),
      },
    })
  }

  // ====== state machine ======

  /**
   * Start the match when the room is allowed to. Returns whether it started. `force` is the host's
   * GDD §3.3 «Старт в любом случае»: readiness is waived once the ready-check window has lapsed,
   * connectivity is not.
   */
  private maybeStart(room: Room, force = false): boolean {
    if (room.phase !== 'lobby') return false
    if (room.players.length < MP_CONFIG.minPlayersToStart) return false
    if (force ? room.players.some((p) => !p.connected) : room.players.some((p) => !p.ready || !p.connected)) return false

    // Block E3 (bo4, GDD §3.1): the series begins — a fresh round-1 seed, and `startRound` owns
    // every round from here on (rounds, breaks, the series score). Single-round leagues fall through.
    if (room.league === 'bo4') {
      room.round = 0
      room.seriesWins.clear()
      room.seriesStats.clear() // block G: the series counters start fresh with the series
      room.seriesLines.clear()
      room.aliveMsBySeat.clear() // block H
      room.eliminationsCaused.clear() // block H
      room.seriesScores.clear() // block H: the series score starts fresh with the series
      room.betweenRounds = false
      // Block E5: the series clock starts here (round 1); endSeries measures the EXP duration bonus
      // across the whole series, not just its last round.
      room.seriesStartAt = this.now()
      // Block G: a new series starts clean — stale disconnect marks from a previous series must
      // not penalise this one. (Rounds do NOT clear this: a bo4 mark spans the whole series.)
      room.disconnectedSeats.clear()
      room.afkWarnedSeats.clear() // block AFK: the series re-warns before eliminating
      this.clearAllAfkTimers(room) // block AFK (startRound arms the round-1 timers)
      return this.startRound(room)
    }

    const seed = this.seedFn() // uint32 per GDD §2.2
    const startTime = this.now() + MP_CONFIG.startDelayMs
    room.phase = 'playing'
    room.eliminated.clear() // a rematch is a clean slate: nobody is out before the first line clears
    room.disconnectedSeats.clear() // block G: the new match starts without stale penalty marks
    this.armAfkTimers(room) // block AFK: idle timers start with the match (the 2 s countdown rides inside the tolerance)
    room.aliveMsBySeat.clear() // block H: survival time and caused eliminations are per match
    room.eliminationsCaused.clear() // block H
    this.clearReadyCheck(room) // the force-start window belongs to the lobby, not to the match
    this.matchStates.set(room.code, new MatchState(
      room.players.map((p) => p.id), seed, this.now, undefined, true, room.targeting,
    ))
    this.clearResync(room) // a rematch gets a fresh resync budget
    // One log file per match: the seed and the roster are the header, everything else is events.
    // A rematch opens a new file, so a room's history stays readable.
    this.matchLog.startMatch({
      code: room.code,
      seed,
      startTime,
      players: room.players.map((p) => ({
        playerId: p.id,
        name: p.name,
        playerIndex: p.playerIndex,
        ...(p.client?.app ? { client: p.client.app } : {}),
      })),
      // Правила этого матча записываются рядом с ним: после изменения env сравнивать два матча
      // без этого — гадание. Лига и таргетинг нужны офлайн-реплею: от них зависит, как атаки
      // выбирают жертву (GDD §1.3), и без них реплей проиграл бы чужую модель мусорки.
      config: {
        version: RUNTIME_VERSION,
        boot: BOOT_ID,
        board: { width: GAME_CONFIG.boardWidth, height: GAME_CONFIG.boardHeight },
        league: room.league,
        targeting: room.targeting,
        mp: { ...MP_CONFIG },
        balance: { ...MP_BALANCE } as Record<string, unknown>,
      },
    })
    // Survival limit per league (GDD §3.1/§3.2): heads-up 180 s, shortlist 300 s. When time is up,
    // the top of the *alive* seats wins; a dead heat ends in a draw. unref(): the timer must not
    // hold the event loop open (tests, graceful shutdown).
    const limitSec = room.league === 'shortlist' ? MP_CONFIG.shortlistTimeLimitSec : MP_CONFIG.timeLimitSec
    const limitTimer = setTimeout(() => {
      this.timeLimitTimers.delete(room.code)
      if (room.phase !== 'playing') return
      this.matchOver(room, 'survival', this.topScorer(room), 'time_limit')
    }, limitSec * 1000)
    limitTimer.unref?.()
    this.timeLimitTimers.set(room.code, limitTimer)
    // Block E4: remember the running match's clock so a spectator joining mid-match sees the same
    // countdown (spectatorWelcome reads these).
    room.matchStartAt = startTime
    room.matchLimitSec = limitSec
    for (const p of room.players) {
      this.send(p.ws, {
        type: ServerMsgType.GameStart,
        payload: { seed, startTime, playerIndex: p.playerIndex, league: room.league, timeLimitSec: limitSec },
      })
    }
    // Block E4: spectators get the same clock/league info (playerIndex -1 = "not a seat"). They
    // render from the relay stream, so the seed rides along but is never used to act.
    for (const s of room.spectators) {
      this.send(s, {
        type: ServerMsgType.GameStart,
        payload: { seed, startTime, playerIndex: -1, league: room.league, timeLimitSec: limitSec },
      })
    }
    this.broadcastSnapshot(room)
    return true
  }

  /**
   * Block E3 (bo4, GDD §3.1): begin one round of the series — a fresh-seed mini-match
   * (shortlist-style) on the league's 90 s clock. Round 1 is called from maybeStart; later rounds
   * from the between-rounds break timer. Each round gets its own match-log file (independently
   * replayable) and its own `game_start` carrying the round number.
   */
  private startRound(room: Room): boolean {
    const seed = this.seedFn() // uint32 per GDD §2.2 — a NEW seed every round (GDD §3.1)
    const startTime = this.now() + MP_CONFIG.startDelayMs
    room.phase = 'playing'
    room.betweenRounds = false
    room.eliminated.clear() // every round is a clean slate: all seats start alive
    room.aliveMsBySeat.clear() // block H: survival time and caused eliminations are per-round
    room.eliminationsCaused.clear() // block H (they roll into seriesScores at endRound)
    this.armAfkTimers(room) // block AFK: a fresh tolerance per round (warned marks persist across the series)
    this.clearReadyCheck(room)
    room.round += 1
    for (const p of room.players) p.reportedLines = 0 // per-round counters feed the time-limit ranking
    this.matchStates.set(room.code, new MatchState(
      room.players.map((p) => p.id), seed, this.now, undefined, true, room.targeting,
    ))
    this.clearResync(room) // each round gets a fresh resync budget
    this.matchLog.startMatch({
      code: room.code,
      seed,
      startTime,
      players: room.players.map((p) => ({
        playerId: p.id,
        name: p.name,
        playerIndex: p.playerIndex,
        ...(p.client?.app ? { client: p.client.app } : {}),
      })),
      // Правила раунда пишутся рядом с ним: лига/таргетинг нужны офлайн-реплею, номер раунда —
      // чтобы файл серии читался по порядку, а seed каждого раунда свой (GDD §3.1).
      config: {
        version: RUNTIME_VERSION,
        boot: BOOT_ID,
        board: { width: GAME_CONFIG.boardWidth, height: GAME_CONFIG.boardHeight },
        league: room.league,
        targeting: room.targeting,
        round: room.round,
        mp: { ...MP_CONFIG },
        balance: { ...MP_BALANCE } as Record<string, unknown>,
      },
    })
    // The round runs the shortlist clock; the timer ends the *round* (endRound), not the match.
    const limitSec = MP_CONFIG.bo4RoundTimeLimitSec
    const limitTimer = setTimeout(() => {
      this.timeLimitTimers.delete(room.code)
      if (room.phase !== 'playing' || room.betweenRounds || !this.rooms.has(room.code)) return
      this.endRound(room, this.topScorer(room), 'survival')
    }, limitSec * 1000)
    limitTimer.unref?.()
    this.timeLimitTimers.set(room.code, limitTimer)
    // Block E4: the round's clock, for spectators joining between rounds.
    room.matchStartAt = startTime
    room.matchLimitSec = limitSec
    for (const p of room.players) {
      if (!p.ws) continue
      this.send(p.ws, {
        type: ServerMsgType.GameStart,
        payload: { seed, startTime, playerIndex: p.playerIndex, league: room.league, timeLimitSec: limitSec, round: room.round },
      })
    }
    // Block E4: spectators track the round via the same message (playerIndex -1 = not a seat).
    for (const s of room.spectators) {
      this.send(s, {
        type: ServerMsgType.GameStart,
        payload: { seed, startTime, playerIndex: -1, league: room.league, timeLimitSec: limitSec, round: room.round },
      })
    }
    this.matchLog.event(room.code, 'round_start', undefined, { round: room.round, seed })
    this.broadcastSnapshot(room)
    return true
  }

  /**
   * Block E3 (bo4): one round ended — the last seat standing (`last_standing`) or the clock ran out
   * (`survival`, top scorer wins). The round winner takes +1 series win; every seat's certified lines
   * for the round are added to the series total (the tie-break). If the series is not decided, a short
   * break follows and the next round starts on a fresh seed.
   */
  private endRound(room: Room, winner: PlayerSlot | null, reason: RoundOverReason): void {
    if (room.phase !== 'playing' || room.betweenRounds) return
    this.clearAllAfkTimers(room) // block AFK: the break (or the verdict) freezes idle detection
    const timer = this.timeLimitTimers.get(room.code)
    if (timer) {
      clearTimeout(timer)
      this.timeLimitTimers.delete(room.code)
    }
    const state = this.matchStates.get(room.code)
    if (winner) room.seriesWins.set(winner.id, (room.seriesWins.get(winner.id) ?? 0) + 1)
    for (const p of room.players) {
      const lines = state?.certifiedLines(p.id) ?? p.reportedLines
      room.seriesLines.set(p.id, (room.seriesLines.get(p.id) ?? 0) + lines)
      // Block G: this round's PC / attack counters roll up into the series totals — the bo4
      // series is rated once at its verdict, from these accumulated numbers.
      const agg = room.seriesStats.get(p.id) ?? { perfectClears: 0, attacksSent: 0, attacksNullified: 0 }
      agg.perfectClears += state?.certifiedPerfectClears(p.id) ?? 0
      agg.attacksSent += state?.certifiedAttacksSent(p.id) ?? 0
      agg.attacksNullified += state?.certifiedAttacksNullified(p.id) ?? 0
      room.seriesStats.set(p.id, agg)
      // Block H (§1.1, decision 3): this round's Match Score rolls into the series total — the
      // verdict parts here are survival and caused eliminations; the win bonus comes once, in
      // endSeries, for the series winner.
      if (!room.eliminated.has(p.id) && room.matchStartAt !== null) {
        room.aliveMsBySeat.set(p.id, (room.aliveMsBySeat.get(p.id) ?? 0) + (this.now() - room.matchStartAt))
      }
      const roundScore = this.composeMatchScore(state, p.id, room.aliveMsBySeat.get(p.id) ?? 0, room.eliminationsCaused.get(p.id) ?? 0, false)
      room.seriesScores.set(p.id, (room.seriesScores.get(p.id) ?? 0) + roundScore)
    }
    const wins = this.seriesWinsMap(room)
    const lines = this.seriesLinesMap(room)
    this.matchLog.event(room.code, 'round_over', winner?.id, {
      round: room.round, winnerId: winner?.id ?? null, reason, wins, lines,
    })
    this.broadcast(room, null, {
      type: ServerMsgType.RoundOver,
      payload: { round: room.round, winnerId: winner?.id ?? null, reason, wins, lines },
    })
    // Series decided? First to `bo4WinsNeeded` round wins, or the last allowed round has been played.
    const reached = [...room.seriesWins.values()].some((w) => w >= MP_CONFIG.bo4WinsNeeded)
    if (reached || room.round >= MP_CONFIG.bo4MaxRounds) {
      this.endSeries(room)
      return
    }
    // Series continues: close this round's log file, run the break, then the next round on a new seed.
    this.matchLog.close(room.code, { reason, detail: `round_${room.round}`, winnerId: winner?.id ?? null })
    room.betweenRounds = true
    const nextRoundAt = this.now() + MP_CONFIG.bo4BreakMs
    this.broadcast(room, null, {
      type: ServerMsgType.BreakStart,
      payload: { round: room.round, nextRound: room.round + 1, nextRoundAt, wins, lines },
    })
    this.broadcastSnapshot(room)
    const breakTimer = setTimeout(() => {
      room.breakTimer = null
      if (room.phase !== 'playing' || !this.rooms.has(room.code)) return
      this.startRound(room)
    }, MP_CONFIG.bo4BreakMs)
    breakTimer.unref?.()
    room.breakTimer = breakTimer
  }

  /**
   * Block E3 (bo4): the series is decided — first to `bo4WinsNeeded` or the last round played. The
   * winner has the most round wins; a tie breaks on total lines, and a full tie is a draw (null).
   * The final `match_over` carries the series standings (wins + total lines per seat).
   */
  private endSeries(room: Room): void {
    if (room.phase === 'over') return
    room.phase = 'over'
    this.matchStates.delete(room.code) // the series is over: its boards are done
    if (room.breakTimer) {
      clearTimeout(room.breakTimer)
      room.breakTimer = null
    }
    const timer = this.timeLimitTimers.get(room.code)
    if (timer) {
      clearTimeout(timer)
      this.timeLimitTimers.delete(room.code)
    }
    const winner = this.seriesWinner(room)
    const results = this.seriesResults(room)
    // Block H (§1, decision 3): the series score = the summed round scores + the win bonus for the
    // series winner, once. Standings themselves stay wins/lines (block E3).
    for (const r of results) {
      r.score = (room.seriesScores.get(r.playerId) ?? 0) + (winner !== null && winner.id === r.playerId ? SCORE_WIN : 0)
    }
    // Block E5: the bo4 series is rated as a whole (approved): one K=24 update per series, placement
    // = series standing, EXP once. Duration spans every round and break (seriesStartAt → now).
    const seriesDurationMs = room.seriesStartAt !== null ? this.now() - room.seriesStartAt : 0
    // Block G: the series counters accumulated in endRound (the MatchState is already gone).
    const statsById = new Map<string, ParticipantMatchStats>()
    for (const p of room.players) {
      statsById.set(p.id, room.seriesStats.get(p.id) ?? { perfectClears: 0, attacksSent: 0, attacksNullified: 0 })
    }
    this.rateMatch(room, results, seriesDurationMs, statsById)
    this.matchLog.event(room.code, 'series_over', winner?.id, {
      rounds: room.round,
      winnerId: winner?.id ?? null,
      results: results.map((r) => ({ playerId: r.playerId, wins: r.wins ?? 0, lines: r.lines })),
    })
    this.matchLog.event(room.code, 'match_over', winner?.id, {
      reason: 'points' as MatchOverReason,
      winnerId: winner?.id ?? null,
      rounds: room.round,
      results,
    })
    for (const p of room.players) {
      if (!p.ws) continue
      this.send(p.ws, {
        type: ServerMsgType.MatchOver,
        payload: { reason: 'points' as MatchOverReason, winnerId: winner?.id ?? null, results },
      })
    }
    // Block E4: spectators see the series verdict too.
    room.matchStartAt = null
    room.matchLimitSec = null
    room.seriesStartAt = null
    for (const s of room.spectators) {
      this.send(s, {
        type: ServerMsgType.MatchOver,
        payload: { reason: 'points' as MatchOverReason, winnerId: winner?.id ?? null, results },
      })
    }
    this.matchLog.close(room.code, { reason: 'points', winnerId: winner?.id ?? null })
    this.broadcastSnapshot(room)
  }

  /** Block E3 (bo4): series winner — most round wins, tie-break total lines; a full tie is a draw. */
  private seriesWinner(room: Room): PlayerSlot | null {
    let best: PlayerSlot | null = null
    let bestWins = -1
    let bestLines = -1
    for (const p of room.players) {
      const w = room.seriesWins.get(p.id) ?? 0
      const l = room.seriesLines.get(p.id) ?? 0
      if (w > bestWins || (w === bestWins && l > bestLines)) {
        best = p
        bestWins = w
        bestLines = l
      }
    }
    if (!best) return null
    // A genuine tie (same wins AND same total lines as the leader) is a draw: no winner.
    const tied = room.players.filter(
      (p) => (room.seriesWins.get(p.id) ?? 0) === bestWins && (room.seriesLines.get(p.id) ?? 0) === bestLines,
    )
    return tied.length === 1 ? best : null
  }

  /** Block E3 (bo4): series standings — wins desc, then total lines desc. */
  private seriesResults(room: Room): MatchResult[] {
    const rows = room.players.map((p) => ({
      p,
      wins: room.seriesWins.get(p.id) ?? 0,
      lines: room.seriesLines.get(p.id) ?? 0,
    }))
    rows.sort((a, b) => (b.wins !== a.wins ? b.wins - a.wins : b.lines - a.lines))
    return rows.map((r, i) => ({
      playerId: r.p.id,
      name: r.p.name,
      placement: i + 1,
      score: 0,
      lines: r.lines,
      wins: r.wins,
    }))
  }

  /** Block E3 (bo4): plain wins-per-player objects for the wire and the snapshot. */
  private seriesWinsMap(room: Room): Record<string, number> {
    const out: Record<string, number> = {}
    for (const p of room.players) out[p.id] = room.seriesWins.get(p.id) ?? 0
    return out
  }

  /** Block E3 (bo4): plain total-lines-per-player objects for the wire and the snapshot. */
  private seriesLinesMap(room: Room): Record<string, number> {
    const out: Record<string, number> = {}
    for (const p of room.players) out[p.id] = room.seriesLines.get(p.id) ?? 0
    return out
  }

  /**
   * Block E (GDD §3.3): arm the force-start window once a lobby room is *full* and somebody still
   * has not readied up. Any change to the roster or to readiness re-evaluates it; the window dies
   * with the room becoming un-full or fully ready.
   */
  private updateReadyCheck(room: Room): void {
    const full = room.players.length === room.maxPlayers
    const stuck = room.players.some((p) => !p.ready)
    const shouldArm = room.phase === 'lobby' && full && stuck && this.readyCheckTimeoutMs > 0
    if (shouldArm && !room.readyCheckTimer) {
      const timer = setTimeout(() => {
        room.readyCheckTimer = null
        if (room.phase !== 'lobby' || room.players.length !== room.maxPlayers) return
        if (room.players.every((p) => p.ready)) return
        room.forceStartArmed = true
        this.broadcastSnapshot(room)
      }, this.readyCheckTimeoutMs)
      timer.unref?.()
      room.readyCheckTimer = timer
    } else if (!shouldArm) {
      this.clearReadyCheck(room)
    }
  }

  private clearReadyCheck(room: Room): void {
    if (room.readyCheckTimer) {
      clearTimeout(room.readyCheckTimer)
      room.readyCheckTimer = null
    }
    room.forceStartArmed = false
  }

  /** Winner by the server-certified line count; exact ties (or zero lines) end in a draw.
   *  Block E: eliminated seats are out of the running — they never win on time. */
  private topScorer(room: Room): PlayerSlot | null {
    const state = this.matchStates.get(room.code)
    const values = room.players
      .filter((p) => !room.eliminated.has(p.id))
      .map((p) => ({ p, lines: state?.certifiedLines(p.id) ?? p.reportedLines }))
    if (!values.length) return null
    const best = Math.max(...values.map((v) => v.lines))
    if (best <= 0) return null
    const top = values.filter((v) => v.lines === best)
    return top.length === 1 ? top[0].p : null
  }

  /** Periodic sweep: fire due deferred attacks, then deliver every due arrival to its victim. */
  private sweepGarbage(): void {
    const now = this.now()
    for (const [code, state] of this.matchStates) {
      const room = this.rooms.get(code)
      // Block E3 (bo4): between rounds the previous round's board is frozen — no attacks fire, no
      // garbage is delivered until the next round starts.
      if (!room || room.phase !== 'playing' || room.betweenRounds) continue
      // Block E (GDD §1.3): `top`/`random` attacks choose their victim *now*, at fire time — the
      // survival ranking may have moved since the lock. Resolved rows are logged as
      // `garbage_scheduled` here (the victim only exists at this moment), exactly the shape the
      // offline replay reads back.
      const { resolved, cancelled: attackCancelled } = state.resolveDueAttacks(now)
      for (const r of resolved) {
        this.matchLog.event(room.code, 'garbage_scheduled', r.attackerId, {
          victimId: r.victimId, applyAt: r.applyAt, rows: r.rows,
        })
      }
      for (const c of attackCancelled) {
        this.matchLog.event(room.code, 'garbage_cancelled', c.victimId, { by: c.by, count: c.count, rows: c.rows })
      }
      for (const p of room.players) {
        if (!p.connected || !p.ws) continue
        const { delivered, cancelled } = state.takeDueArrivals(p.id, now)
        if (delivered.length) {
          // Rows are logged on delivery (not at scheduling) because the replay needs the rows the
          // client was actually told to insert, in the order the client inserts them.
          this.matchLog.event(room.code, 'garbage_delivered', p.id, {
            arrivals: delivered.map((a) => ({ applyAt: a.applyAt, rows: a.rows })),
          })
          this.send(p.ws, { type: ServerMsgType.GarbageArrive, payload: { arrivals: delivered } })
        }
        // Immunity dropped rows are logged for the same reason scheduled rows are: they consumed
        // the match's RNG, and a replay that regenerates garbage from the seed cannot know that.
        for (const c of cancelled) {
          this.matchLog.event(room.code, 'garbage_cancelled', p.id, { by: c.by, count: c.count, rows: c.rows })
        }
      }
    }
  }

  /**
   * Block E5: rate a finished match (or bo4 series) and attach the per-seat rating delta to the
   * results that ride back on `match_over`. Seats without a profileId are not rated; with no profile
   * store wired (unit tests, rating disabled) the results pass through untouched. Called *before*
   * the match log so the JSONL carries the rating history too.
   */
  /**
   * Block H (§1.1/§1.2): one seat's Match Score — the certified replay parts (clears, perfect
   * clears, nullified rows) plus the verdict parts (survival time, win bonus, caused eliminations).
   * `isWinner` carries SCORE_WIN; bo4 passes false per round and adds the bonus once in endSeries.
   */
  private composeMatchScore(
    state: MatchState | undefined, playerId: string, aliveMs: number,
    eliminationsCaused: number, isWinner: boolean,
  ): number {
    return (state?.certifiedClearScore(playerId) ?? 0)
      + SCORE_PERFECT_CLEAR * (state?.certifiedPerfectClears(playerId) ?? 0)
      + SCORE_PER_NULLIFIED_ROW * (state?.certifiedAttacksNullified(playerId) ?? 0)
      + Math.floor(Math.max(0, aliveMs) / 10_000) // clamp: exits during the countdown pay zero, never negative
      + (isWinner ? SCORE_WIN : 0)
      + SCORE_ELIM * eliminationsCaused
  }

  private rateMatch(room: Room, results: MatchResult[], durationMs: number, statsById?: Map<string, ParticipantMatchStats>): void {
    if (!this.profileService || results.length === 0) return
    const profileById = new Map(room.players.map((p) => [p.id, p.profileId]))
    const participants = results.map((r) => ({
      // Block G: seats that lost their connection carry the P5 early-exit penalty (S×0.5, floor
      // -0.2) — owner decision 1 in docs/PLAN_BLOCK_G.md; the flag is set on 'disconnect'/'reload'.
      disconnected: room.disconnectedSeats.has(r.playerId),
      // Block G: server-side stats (not protocol — owner decision 6); absent → zero.
      perfectClears: statsById?.get(r.playerId)?.perfectClears ?? 0,
      attacksSent: statsById?.get(r.playerId)?.attacksSent ?? 0,
      attacksNullified: statsById?.get(r.playerId)?.attacksNullified ?? 0,
      // Block H: the certified score rides into the profile for best_score (PLAN_BLOCK_H H3).
      score: r.score,
      playerId: r.playerId,
      profileId: profileById.get(r.playerId),
      name: r.name,
      placement: r.placement,
      lines: r.lines,
    }))
    const updates = this.profileService.applyMatchResults({
      league: room.league,
      // A match that ends during the start countdown (or under a test clock that never advances)
      // can report a negative span; the duration EXP bonus only cares about "over 2 minutes".
      durationMs: Math.max(0, durationMs),
      participants,
    })
    if (updates.length === 0) return
    const ratingById = new Map(updates.map((u) => [u.playerId, u]))
    for (const r of results) {
      const u = ratingById.get(r.playerId)
      if (!u) continue
      const rating: PlayerMatchRating = {
        mmrDelta: u.mmrDelta,
        newMmr: u.newMmr,
        tier: u.tier,
        expGained: u.expGained,
        newLevel: u.newLevel,
        levelUp: u.levelUp,
      }
      r.rating = rating
    }
  }

  private matchOver(room: Room, reason: MatchOverReason, winner: PlayerSlot | null, detail?: MatchOverDetail): void {
    if (room.phase === 'over') return
    room.phase = 'over'
    const state = this.matchStates.get(room.code)
    this.matchStates.delete(room.code)
    this.clearResync(room)
    this.clearAllAfkTimers(room) // block AFK: the match is over — no idle clocks left running
    const limitTimer = this.timeLimitTimers.get(room.code)
    if (limitTimer) {
      clearTimeout(limitTimer)
      this.timeLimitTimers.delete(room.code)
    }
    const alive = room.players
    // Block E (shortlist/bo4): the last seat standing wins, and the eliminated seats are ranked
    // below it — most certified lines first, the one who survived longest on a tie. Heads-up keeps
    // the plain "winner first, the rest after" ordering.
    let ordered: PlayerSlot[]
    if (reason === 'last_standing') {
      const elimOrder = new Map<string, number>()
      let i = 0
      for (const id of room.eliminated) elimOrder.set(id, i++)
      const rest = alive
        .filter((p) => room.eliminated.has(p.id))
        .sort((a, b) => {
          const la = state?.certifiedLines(a.id) ?? a.reportedLines
          const lb = state?.certifiedLines(b.id) ?? b.reportedLines
          if (lb !== la) return lb - la
          return (elimOrder.get(b.id) ?? 0) - (elimOrder.get(a.id) ?? 0)
        })
      ordered = winner ? [winner, ...rest] : rest
    } else {
      ordered = winner ? [winner, ...alive.filter((p) => p !== winner)] : [...alive]
    }
    // Block H (§1.1): survivors bank the tail of their survival time, then every seat's Match
    // Score is composed from the certified replay parts and the verdict parts.
    for (const p of room.players) {
      if (!room.eliminated.has(p.id) && room.matchStartAt !== null) {
        room.aliveMsBySeat.set(p.id, (room.aliveMsBySeat.get(p.id) ?? 0) + (this.now() - room.matchStartAt))
      }
    }
    const scoresById = new Map<string, number>()
    for (const p of room.players) {
      scoresById.set(p.id, this.composeMatchScore(
        state, p.id, room.aliveMsBySeat.get(p.id) ?? 0,
        room.eliminationsCaused.get(p.id) ?? 0, winner !== null && winner.id === p.id,
      ))
    }
    const results: MatchResult[] = ordered.map((p, i) => ({
      playerId: p.id,
      name: p.name,
      placement: i + 1,
      // Block H (§1): the score is the certified Match Score — replay parts + verdict parts.
      score: scoresById.get(p.id) ?? 0,
      lines: state?.certifiedLines(p.id) ?? p.reportedLines,
    }))
    // Block E5: rate the match (heads-up/shortlist) before it rides to the log and the wire. The
    // duration is measured from the nominal start (the countdown target), i.e. actual play time.
    const durationMs = room.matchStartAt !== null ? this.now() - room.matchStartAt : 0
    // Block G: single-round leagues read the counters straight off the MatchState — the map entry
    // is deleted just above, but `state` was captured before that and stays valid.
    const statsById = new Map<string, ParticipantMatchStats>()
    for (const p of room.players) {
      statsById.set(p.id, {
        perfectClears: state?.certifiedPerfectClears(p.id) ?? 0,
        attacksSent: state?.certifiedAttacksSent(p.id) ?? 0,
        attacksNullified: state?.certifiedAttacksNullified(p.id) ?? 0,
      })
    }
    this.rateMatch(room, results, durationMs, statsById)
    this.matchLog.event(room.code, 'match_over', winner?.id, {
      reason,
      detail,
      winnerId: winner?.id ?? null,
      results,
      // Расход RNG матчем: офлайн-реплей сверяет свой. Разница чисел = поток генератора разошёлся,
      // и значит содержимое мусорки в реплее не то, что видел матч (не вина игроков).
      ...(state ? { rngCalls: state.rngUsage } : {}),
    })
    this.matchLog.close(room.code, { reason, detail, winnerId: winner?.id ?? null })
    // Block E4: the match clock is over — spectators stop counting down and see the results too.
    room.matchStartAt = null
    room.matchLimitSec = null
    for (const p of alive) {
      // `detail` rides to both seats: each of them renders its own point of view of the same event.
      this.send(p.ws, { type: ServerMsgType.MatchOver, payload: { reason, detail, winnerId: winner?.id ?? null, results } })
    }
    for (const s of room.spectators) {
      this.send(s, { type: ServerMsgType.MatchOver, payload: { reason, detail, winnerId: winner?.id ?? null, results } })
    }
    this.broadcastSnapshot(room)
  }

  /**
   * Block E (shortlist/bo4, GDD §3.2): a seat leaves the *running* match without ending it. The
   * replay cancels everything already flying towards the seat, the room marks it, and the
   * survivors keep playing — until one seat remains, and then it is `last_standing`.
   */
  private eliminateSeat(room: Room, slot: PlayerSlot, reason: EliminationReason): void {
    // A break is not a running round: nothing is eliminated between bo4 rounds (the seat simply
    // carries into the next round, or reconnects).
    if (room.phase !== 'playing' || room.betweenRounds || room.eliminated.has(slot.id)) return
    const state = this.matchStates.get(room.code)
    if (state) {
      const { cancelledArrivals, cancelledAttacks } = state.eliminatePlayer(slot.id)
      for (const c of cancelledArrivals) {
        this.matchLog.event(room.code, 'garbage_cancelled', c.victimId, { by: c.by, count: c.count, rows: c.rows })
      }
      for (const c of cancelledAttacks) {
        this.matchLog.event(room.code, 'garbage_cancelled', c.attackerId, { by: 'eliminated', count: c.rows.length, rows: c.rows })
      }
    }
    this.clearAfkTimer(room, slot.id) // block AFK: an out seat has no idle timer
    room.eliminated.add(slot.id)
    // Block H (§1.1): bank the survival time of the seat that is going out now; survivors bank
    // their tail at the verdict (matchOver / endRound).
    if (room.matchStartAt !== null) {
      room.aliveMsBySeat.set(slot.id, (room.aliveMsBySeat.get(slot.id) ?? 0) + (this.now() - room.matchStartAt))
    }
    // Block G: losing the connection (grace-expired drop, or a reload that cost the seat its
    // board) marks the seat for the P5 early-exit penalty at rating time. Voluntary exits,
    // surrenders, topouts and anticheat forfeits do NOT mark (owner decision 1, PLAN_BLOCK_G).
    // Block AFK (Q3): an idle elimination carries the same P5 mark as a connection loss.
    if (reason === 'disconnect' || reason === 'reload' || reason === 'afk') room.disconnectedSeats.add(slot.id)
    // Block H (§1.1, decision 2): a top-out caused by garbage credits +20 to the last attacker
    // behind the victim's queue. Surrenders, forfeits and anticheat losses attribute nobody.
    if (reason === 'topout' && state) {
      const attacker = state.lastGarbageAttacker(slot.id)
      if (attacker && attacker !== slot.id && !room.eliminated.has(attacker)) {
        room.eliminationsCaused.set(attacker, (room.eliminationsCaused.get(attacker) ?? 0) + 1)
      }
    }
    this.matchLog.event(room.code, 'player_eliminated', slot.id, {
      seat: slot.playerIndex,
      name: slot.name,
      reason,
      phase: room.phase,
    })
    const survivors = room.players.filter((p) => !room.eliminated.has(p.id)).map((p) => p.id)
    this.broadcast(room, null, {
      type: ServerMsgType.PlayerEliminated,
      payload: { playerId: slot.id, name: slot.name, reason, survivors },
    })
    this.broadcastSnapshot(room)
    // The round (and, in single-round leagues, the match) ends the moment one seat is left in it.
    if (survivors.length <= 1) {
      const winnerSlot = survivors.length === 1 ? room.players.find((p) => p.id === survivors[0]) ?? null : null
      if (room.league === 'bo4') {
        // Block E3: in a series the last seat standing wins the *round*, not the match — the series
        // score decides the match (endRound → endSeries).
        this.endRound(room, winnerSlot, 'last_standing')
      } else {
        this.matchOver(room, 'last_standing', winnerSlot)
      }
    }
  }

  private reopenLobby(room: Room): void {
    room.phase = 'lobby'
    room.eliminated.clear() // a rematch is a clean slate
    // Block E3 (bo4): a rematch is a brand-new series — round 1, an empty scoreboard, no break running.
    room.disconnectedSeats.clear() // block G: a rematch is a clean slate for the penalty marks too
    room.afkWarnedSeats.clear() // block AFK: a rematch re-warns before eliminating
    this.clearAllAfkTimers(room) // block AFK
    room.round = 0
    room.seriesWins.clear()
    room.seriesLines.clear()
    room.betweenRounds = false
    room.seriesStats.clear() // block G
    // Block E4: the match clock is reset with the room.
    room.matchStartAt = null
    room.matchLimitSec = null
    room.aliveMsBySeat.clear() // block H: a rematch is a clean slate for the score inputs too
    room.eliminationsCaused.clear() // block H
    room.seriesScores.clear() // block H
    // Block E5: a rematch is a fresh series — the series clock resets with it.
    room.seriesStartAt = null
    if (room.breakTimer) {
      clearTimeout(room.breakTimer)
      room.breakTimer = null
    }
    for (const p of room.players) {
      p.ready = false
      p.reportedLines = 0
    }
    this.updateReadyCheck(room)
  }

  // ====== block F: matchmaking (05_RATING §4) ======

  /**
   * Block F: attach the process-wide Matchmaker after construction. index.ts builds the room
   * server first (so the scan can feed proposals back into it) and attaches the queue right
   * after; queue messages are refused with a bad_request until then. Idempotent.
   */
  attachMatchmaker(matchmaker: Matchmaker): void {
    this.matchmaker = matchmaker
  }

  /**
   * Block F: the scan formed a match — announce it to every participant (`queue_status` found +
   * the `match_found` cards, §4.2) and arm the confirmation window. Public because the
   * Matchmaker's scan calls it (wired in index.ts); tests drive `matchmaker.tick()` + this.
   */
  handleMatchFound(proposal: MatchProposal): void {
    if (!this.matchmaker) return
    const pending: PendingMatch = { proposal, confirmed: new Set(), timer: null }
    for (const t of proposal.tickets) this.pendingMatches.set(t.profileId, pending)
    // Defensive: a participant whose queue socket is already gone collapses the match on the
    // spot (the rest requeue). Single-threaded Node makes this near-unreachable, but a popup
    // must never wait for a ghost.
    const missing = proposal.tickets
      .filter((t) => !this.queueSockets.has(t.profileId))
      .map((t) => t.profileId)
    if (missing.length > 0) {
      this.collapseMatch(pending, new Set(missing))
      return
    }
    for (const t of proposal.tickets) {
      const sock = this.queueSockets.get(t.profileId)
      if (!sock) continue // unreachable after the check above; keeps the compiler honest
      const st = this.matchmaker.status(t.profileId)
      this.send(sock.ws, { type: ServerMsgType.QueueStatus, payload: { state: 'found', waitedSec: st?.waitedSec ?? 0 } })
      this.send(sock.ws, {
        type: ServerMsgType.MatchFound,
        payload: {
          matchId: proposal.matchId,
          league: proposal.league,
          players: proposal.tickets.map((x) => ({ name: x.name, mmr: x.mmr })),
          confirmSec: proposal.confirmSec,
        },
      })
    }
    // The confirm window: when it lapses, everyone who has not confirmed leaves the search and
    // the rest requeue with their wait kept. unref(): must not hold the event loop open.
    pending.timer = setTimeout(() => {
      pending.timer = null
      // The match may have been seated or collapsed in the meantime (the timer is then cleared);
      // the identity guard keeps this honest even if that ever changes.
      if (this.pendingMatches.get(proposal.tickets[0].profileId) !== pending) return
      const dropped = new Set(
        proposal.tickets.filter((t) => !pending.confirmed.has(t.profileId)).map((t) => t.profileId),
      )
      this.collapseMatch(pending, dropped)
    }, this.matchConfirmMs)
    pending.timer.unref?.()
  }

  /**
   * Block F (§4): enter the matchmaking queue. Only clients with a profileId queue (owner
   * decision): the matchmaker reads MMR/RD from the profile store, never from the wire. A player
   * already in a room is refused; a profile already queued with a live socket is refused too,
   * while a reconnect (half-open socket the server has not noticed yet) re-points the seat and
   * keeps the wait.
   */
  private queueJoin(
    ws: ClientSocket,
    payload: { league?: string; targeting?: string; profileId?: string; name?: string; client?: ClientInfoPayload } | undefined,
  ): void {
    if (!this.matchmaker) {
      this.sendError(ws, MpErrorCode.BadRequest, 'Matchmaking is not available')
      return
    }
    if (this.findPlayer(ws)) {
      this.sendError(ws, MpErrorCode.BadPhase, 'Leave the current room first')
      return
    }
    const profileId = sanitizeProfileId(payload?.profileId)
    if (!profileId) {
      this.sendError(ws, MpErrorCode.BadRequest, 'profileId is required to join the queue')
      return
    }
    const existing = this.matchmaker.find(profileId)
    if (existing) {
      const prev = this.queueSockets.get(profileId)
      if (prev && prev.ws.readyState === WS_OPEN) {
        this.sendError(ws, MpErrorCode.BadPhase, 'You are already in the queue')
        return
      }
      // Reconnect with the same profile: the ticket (and its joined_at) survived, the socket is
      // new — re-point it and answer with the wait so far.
      this.queueSockets.set(profileId, { ws, client: this.clientStamp(payload?.client) })
      const st = this.matchmaker.status(profileId)
      this.send(ws, { type: ServerMsgType.QueueStatus, payload: { state: 'queued', waitedSec: st?.waitedSec ?? 0 } })
      return
    }
    const result = this.matchmaker.join({
      profileId,
      name: payload?.name,
      league: payload?.league,
      targeting: payload?.targeting,
    })
    if (!result.ok) {
      const message =
        result.error === 'already_queued' ? 'You are already in the queue'
        : result.error === 'invalid_league' ? 'Unknown league (heads_up | shortlist | bo4)'
        : result.error === 'invalid_targeting' ? 'Unknown targeting mode (top | all | random)'
        : 'profileId is required to join the queue'
      this.sendError(ws, MpErrorCode.BadRequest, message)
      return
    }
    this.queueSockets.set(profileId, { ws, client: this.clientStamp(payload?.client) })
    this.send(ws, { type: ServerMsgType.QueueStatus, payload: { state: 'queued', waitedSec: 0 } })
  }

  /** Block F: cancel the search. Leaving while a match is pending collapses it (like a decline). */
  private queueLeave(ws: ClientSocket): void {
    if (!this.matchmaker) return
    const profileId = this.queuedProfileOf(ws)
    if (!profileId) {
      this.sendError(ws, MpErrorCode.NotInRoom, 'Not in the matchmaking queue')
      return
    }
    const pending = this.pendingMatches.get(profileId)
    if (pending) {
      this.collapseMatch(pending, new Set([profileId]))
      return
    }
    this.queueSockets.delete(profileId)
    this.matchmaker.leave(profileId)
  }

  /**
   * Block F (§4.2): confirm the proposed match. When every participant has confirmed, the server
   * seats everyone into a fresh room (auto-ready) and the match starts. A repeated confirm is a
   * no-op (idempotent), so a double-click cannot corrupt the roster.
   */
  private queueConfirm(ws: ClientSocket): void {
    if (!this.matchmaker) {
      this.sendError(ws, MpErrorCode.BadRequest, 'Matchmaking is not available')
      return
    }
    const profileId = this.queuedProfileOf(ws)
    if (!profileId) {
      this.sendError(ws, MpErrorCode.NotInRoom, 'Not in the matchmaking queue')
      return
    }
    const pending = this.pendingMatches.get(profileId)
    if (!pending) {
      this.sendError(ws, MpErrorCode.BadPhase, 'No match to confirm')
      return
    }
    pending.confirmed.add(profileId)
    if (pending.confirmed.size < pending.proposal.tickets.length) return
    this.seatMatchedRoom(pending)
  }

  /** Block F (§4.2): decline — the decliner leaves the search, the rest requeue with their wait kept. */
  private queueDecline(ws: ClientSocket): void {
    if (!this.matchmaker) return
    const profileId = this.queuedProfileOf(ws)
    if (!profileId) {
      this.sendError(ws, MpErrorCode.NotInRoom, 'Not in the matchmaking queue')
      return
    }
    const pending = this.pendingMatches.get(profileId)
    if (!pending) {
      this.sendError(ws, MpErrorCode.BadPhase, 'No match to decline')
      return
    }
    this.collapseMatch(pending, new Set([profileId]))
  }

  /**
   * Block F: leave the queue without a message — the socket is doing something else (creating,
   * joining or spectating a room). A player sitting in a pending match collapses it for the
   * others (they requeue; this socket stops being part of the search).
   */
  private dropFromQueue(ws: ClientSocket): void {
    const profileId = this.queuedProfileOf(ws)
    if (!profileId) return
    const pending = this.pendingMatches.get(profileId)
    if (pending) {
      this.collapseMatch(pending, new Set([profileId]))
      return
    }
    this.queueSockets.delete(profileId)
    this.matchmaker?.leave(profileId)
  }

  /**
   * Block F: a formed match fell through — one participant declined, timed out, dropped, or
   * walked into a room. The dropped profile(s) leave the search; everyone else is back in the
   * queue with `joined_at` kept (a failed match must not restart their wait). The dropped side
   * gets no message: the decliner knows, the timed-out client's countdown expired, the dropped
   * socket is gone.
   */
  private collapseMatch(pending: PendingMatch, dropped: Set<string>): void {
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    for (const t of pending.proposal.tickets) this.pendingMatches.delete(t.profileId)
    for (const t of pending.proposal.tickets) {
      if (dropped.has(t.profileId)) {
        this.matchmaker?.leave(t.profileId)
        this.queueSockets.delete(t.profileId)
        continue
      }
      this.matchmaker?.requeue(t)
      const sock = this.queueSockets.get(t.profileId)
      if (sock) {
        const st = this.matchmaker?.status(t.profileId)
        this.send(sock.ws, { type: ServerMsgType.QueueStatus, payload: { state: 'queued', waitedSec: st?.waitedSec ?? 0 } })
      }
    }
  }

  /**
   * Block F (§4.2 → owner decision 2): everyone confirmed — seat the tickets into a fresh room
   * (the league comes from the queue), auto-ready every seat and start. Seat order is the
   * proposal's FIFO order: the first seated is the host, and its targeting preference becomes the
   * room's (§4.3). The players then live the ordinary room flow — RoomCreated → game_start — and
   * block E5 rates the match automatically at match over (the seats carry profileIds).
   */
  private seatMatchedRoom(pending: PendingMatch): void {
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    const { proposal } = pending
    const league = proposal.league
    // Targeting: the first seated player's preference (owner decision); heads-up forces `top`
    // exactly like createRoom (GDD §1.3). Per-league defaults mirror createRoom (bo4 also 1v1).
    const targeting: TargetingMode =
      league === 'heads_up' ? 'top' : proposal.tickets[0].targeting ?? 'top'
    const defaultMax = league === 'shortlist' || league === 'bo4' ? 4 : MP_CONFIG.defaultMaxPlayers
    const code = this.generateCode()
    const room: Room = {
      code, phase: 'lobby', maxPlayers: defaultMax, players: [], chat: [], createdAt: this.now(),
      name: `Комната ${code}`,
      league,
      targeting,
      password: null,
      eliminated: new Set(),
      disconnectedSeats: new Set(),
      afkWarnedSeats: new Set(),
      afkTimers: new Map(),
      seriesStats: new Map(),
      forceStartArmed: false,
      readyCheckTimer: null,
      round: 0,
      seriesWins: new Map(),
      seriesLines: new Map(),
      aliveMsBySeat: new Map(),
      eliminationsCaused: new Map(),
      seriesScores: new Map(),
      betweenRounds: false,
      breakTimer: null,
      spectators: new Set(),
      matchStartAt: null,
      matchLimitSec: null,
      seriesStartAt: null,
    }
    for (const t of proposal.tickets) {
      const sock = this.queueSockets.get(t.profileId)
      if (!sock) continue // unreachable: a missing socket collapses the match earlier
      const slot = this.addPlayer(room, sock.ws, t.name, room.players.length === 0, sock.client, t.profileId)
      slot.ready = true // owner decision 2: auto-ready — the match starts right away
      this.send(sock.ws, {
        type: ServerMsgType.RoomCreated,
        payload: { room: this.snapshot(room), token: slot.token, playerId: slot.id },
      })
      this.queueSockets.delete(t.profileId)
    }
    // The room joins the registry before the first broadcast: snapshots, match_over and the
    // lobby list all key on it (createRoom does the same, just earlier in its flow).
    this.rooms.set(code, room)
    for (const t of proposal.tickets) this.pendingMatches.delete(t.profileId)
    this.matchLog.event(code, 'mm_seated', undefined, {
      matchId: proposal.matchId,
      league,
      players: proposal.tickets.map((t) => ({ profileId: t.profileId, name: t.name, mmr: t.mmr })),
    })
    this.broadcastSnapshot(room)
    this.maybeStart(room) // everyone is ready and connected → the match starts
  }

  /**
   * Block F: a socket that drops while matchmaking leaves the queue; if it sat in a pending
   * match, the match collapses (the others requeue with their wait kept). Queued sockets hold no
   * seat, so the room grace/forfeit path in `onSocketClosed` never sees them — and a queued
   * socket has no rejoin grace at all (owner decision: disconnect from the queue = removal).
   */
  private onQueueSocketClosed(ws: ClientSocket): void {
    let profileId: string | null = null
    for (const [pid, entry] of this.queueSockets) {
      if (entry.ws === ws) {
        profileId = pid
        break
      }
    }
    if (!profileId) return
    const pending = this.pendingMatches.get(profileId)
    if (pending) {
      this.collapseMatch(pending, new Set([profileId]))
      return
    }
    this.queueSockets.delete(profileId)
    this.matchmaker?.leave(profileId)
  }

  /** Block F: the profileId a queue socket earned, or null (the queue is small — a scan is fine). */
  private queuedProfileOf(ws: ClientSocket): string | null {
    for (const [profileId, entry] of this.queueSockets) {
      if (entry.ws === ws) return profileId
    }
    return null
  }

  // ====== disconnect / grace ======

  private onSocketClosed(ws: ClientSocket): void {
    this.violations.delete(ws)
    // Block E4: a spectator socket leaves no trace beyond the room's watcher count — no seat, no
    // grace timer, no forfeit. Drop it and let the «👁 N» counter tick down.
    const specCode = this.spectatorSockets.get(ws)
    if (specCode) {
      this.spectatorSockets.delete(ws)
      const room = this.rooms.get(specCode)
      if (room && room.spectators.delete(ws)) {
        this.matchLog.event(room.code, 'spectator_left', undefined, { spectators: room.spectators.size, reason: 'disconnect' })
        this.broadcastSnapshot(room)
      }
      return
    }
    // Block F: a socket that drops while matchmaking leaves the queue; if it sat in a pending
    // match, the match collapses (the others requeue with their wait kept). Queued sockets hold
    // no seat, so the room path below never sees them.
    if (this.matchmaker) this.onQueueSocketClosed(ws)
    const ctx = this.socketToPlayer.get(ws)
    if (!ctx) return
    this.socketToPlayer.delete(ws)
    const room = this.rooms.get(ctx.code)
    const slot = room?.players.find((p) => p.id === ctx.playerId)
    // Every socket that was mapped to a seat leaves a line — even a stale one, and even after the
    // match already ended. The moment the connection died is the evidence in a dispute like
    // "nobody reloaded the page": a drop at :12 and a surrender claiming 'reload' at :40 are two
    // different stories in the log.
    const ownsSeat = slot ? slot.ws === ws : false
    this.matchLog.event(ctx.code, 'socket_closed', ctx.playerId, {
      phase: room?.phase ?? 'unknown',
      stale: !ownsSeat,
      seat: slot?.playerIndex ?? null,
      name: slot?.name ?? null,
      graceUntil: ownsSeat && room?.phase === 'playing' && this.graceMs > 0 ? this.now() + this.graceMs : null,
      // Транспортные счётчики `ws` на момент разрыва: «канал был дерганым» перестаёт быть словами.
      transport: ws.transportStats ?? null,
    })
    if (!room || !slot || !ownsSeat) return

    slot.ws = null
    slot.connected = false
    this.broadcastSnapshot(room)

    // Block E: a seat that is already out (eliminated) needs neither the "opponent dropped"
    // announcement nor a grace timer — its match is over, the room keeps it for the standings.
    if (room.eliminated.has(slot.id)) return

    if (room.phase === 'playing') {
      // Mid-match the versus screen has no roster to show this in, and silence is indistinguishable
      // from "the opponent is hiding". Say it the moment the socket drops, with the deadline a
      // return still counts against — the survivor then knows what they are waiting for.
      this.broadcast(room, ws, {
        type: ServerMsgType.OpponentDropped,
        payload: {
          playerId: slot.id,
          name: slot.name,
          returnBy: this.graceMs > 0 ? this.now() + this.graceMs : null,
        },
      })
    }

    if (this.graceMs <= 0) {
      this.finalizeDisconnect(room, slot, 'disconnect_timeout')
      return
    }
    this.clearAfkTimer(room, slot.id) // block AFK: a dropped seat is on the grace path, not idle
    slot.graceTimer = setTimeout(() => {
      slot.graceTimer = null
      if (!slot.connected) this.finalizeDisconnect(room, slot, 'disconnect_timeout')
    }, this.graceMs)
  }

  // ====== Block AFK (design.game/07_AFK_DETECTION.md): idle detection in a running round ======

  /** Arm the idle timer for every seat of a running match/round (a fresh tolerance each round). */
  private armAfkTimers(room: Room): void {
    for (const p of room.players) this.armAfkTimer(room, p)
  }

  /**
   * Arm (or re-arm) one seat's idle timer: after MP_CONFIG.afkTimeoutMs without a well-formed
   * piece_lock the seat gets a warning; the next timeout eliminates it (reason 'afk', P5 like a
   * disconnect — owner decisions Q2/Q3). No-op outside a running round: lobby, bo4 break and
   * eliminated seats have no idle clock.
   */
  private armAfkTimer(room: Room, slot: PlayerSlot): void {
    if (room.phase !== 'playing' || room.betweenRounds || room.eliminated.has(slot.id)) return
    this.clearAfkTimer(room, slot.id)
    const timer = setTimeout(() => {
      room.afkTimers.delete(slot.id)
      this.onAfkTimeout(room, slot.id)
    }, this.afkTimeoutMs)
    timer.unref?.() // same rule as the other room timers: never hold the event loop open
    room.afkTimers.set(slot.id, timer)
  }

  private clearAfkTimer(room: Room, playerId: string): void {
    const timer = room.afkTimers.get(playerId)
    if (timer) {
      clearTimeout(timer)
      room.afkTimers.delete(playerId)
    }
  }

  private clearAllAfkTimers(room: Room): void {
    for (const id of [...room.afkTimers.keys()]) this.clearAfkTimer(room, id)
  }

  /** A well-formed lock proves the seat is alive: restart its tolerance window. */
  private resetAfkTimer(room: Room, playerId: string): void {
    const slot = room.players.find((p) => p.id === playerId)
    if (slot) this.armAfkTimer(room, slot)
  }

  /** Idle timeout fired: warn once (the mark is sticky for the series), then eliminate. */
  private onAfkTimeout(room: Room, playerId: string): void {
    const slot = room.players.find((p) => p.id === playerId)
    if (!slot || room.phase !== 'playing' || room.betweenRounds || room.eliminated.has(playerId)) return
    if (!room.afkWarnedSeats.has(playerId)) {
      room.afkWarnedSeats.add(playerId)
      this.send(slot.ws, {
        type: ServerMsgType.AfkWarning,
        payload: { playerId, secondsLeft: Math.round(this.afkTimeoutMs / 1000) },
      })
      this.matchLog.event(room.code, 'afk_warning', playerId, { timeoutMs: this.afkTimeoutMs })
      this.armAfkTimer(room, slot) // second window: the warning is spent, the next timeout eliminates
      return
    }
    this.matchLog.event(room.code, 'afk_elimination', playerId, { timeoutMs: this.afkTimeoutMs })
    this.eliminateSeat(room, slot, 'afk')
  }

  private finalizeDisconnect(room: Room, slot: PlayerSlot, reason: 'left' | 'disconnect_timeout'): void {
    this.matchLog.event(room.code, reason === 'left' ? 'seat_removed_left' : 'grace_expired', slot.id, {
      // Кто именно ушёл и почему: в PRA4 по логу нельзя было понять, какое место сняли и можно ли
      // в эту комнату было вернуться.
      seat: slot.playerIndex,
      name: slot.name,
      reason,
      phase: room.phase,
    })
    if (room.phase === 'playing') {
      if (room.league !== 'heads_up') {
        // Block E (GDD §3.2): a dropped FFA seat is *eliminated* when its grace runs out — the
        // match keeps going, and the seat stays in the roster (and the final standings) as out.
        this.eliminateSeat(room, slot, 'disconnect')
        return
      }
      // GDD: a disconnected player freezes out of the match — the others play on. In a 1v1 the
      // remaining player wins by forfeit; with more seats the verdict stays honest this way too.
      const opponent = this.firstOtherPlayer(room, slot)
      // Reaching this line means the grace ran out (a walk-out already closed the match above).
      // Block G: heads-up marks the drop too — the S-values there are 1/0, so the penalty is an
      // arithmetic no-op, but the flag keeps the log and any future model honest.
      if (reason === 'disconnect_timeout') room.disconnectedSeats.add(slot.id)
      this.matchOver(room, 'forfeit', opponent, reason === 'left' ? 'left_room' : 'disconnect')
    }
    this.removePlayer(room, slot, reason)
  }

  private removePlayer(room: Room, slot: PlayerSlot, reason: 'left' | 'disconnect_timeout'): void {
    const at = room.players.indexOf(slot)
    this.clearAfkTimer(room, slot.id) // block AFK: a removed seat has no idle timer
    if (at >= 0) room.players.splice(at, 1)
    if (slot.graceTimer) {
      clearTimeout(slot.graceTimer)
      slot.graceTimer = null
    }
    // Host handover: the earliest remaining player inherits the host flag.
    if (slot.host && room.players.length > 0 && !room.players.some((p) => p.host)) {
      room.players[0].host = true
    }
    // Block E: a smaller room is no longer "full", so the force-start window dies with the seat.
    this.updateReadyCheck(room)
    this.broadcast(room, null, {
      type: ServerMsgType.PlayerLeft,
      payload: { playerId: slot.id, name: slot.name, reason },
    })
    if (room.players.length === 0) this.rooms.delete(room.code)
    else this.broadcastSnapshot(room)
  }

  // ====== helpers ======

  /**
   * Client-supplied build stamp: never trusted, never allowed to bloat a log line. Control chars and
   * over-long strings are what a hostile or broken client sends; the value only ever goes to the log.
   */
  private clientStamp(client: ClientInfoPayload | undefined): ClientInfoPayload | undefined {
    const raw = typeof client?.app === 'string' ? client.app : ''
    const clean = raw.replace(/[^\x21-\x7e]/g, '').slice(0, 40)
    return clean ? { app: clean } : undefined
  }

  private addPlayer(
    room: Room, ws: ClientSocket, name: string, host: boolean,
    client?: ClientInfoPayload, profileId?: string,
  ): PlayerSlot {
    const nextIndex = room.players.reduce((m, p) => Math.max(m, p.playerIndex), -1) + 1
    const slot: PlayerSlot = {
      id: randomUUID(),
      name,
      playerIndex: nextIndex,
      token: randomUUID(),
      ws,
      connected: true,
      ready: false,
      host,
      graceTimer: null,
      reportedLines: 0,
      ...(client?.app ? { client: { app: client.app } } : {}),
      ...(profileId ? { profileId } : {}),
    }
    room.players.push(slot)
    this.socketToPlayer.set(ws, { code: room.code, playerId: slot.id })
    // Место занято — пишем сразу (до матча файл ещё не открыт, лог-стор догонит его в заголовке):
    // «кто и из какого билда зашёл в лобби» иначе не восстановить вообще.
    this.matchLog.event(room.code, 'seat_joined', slot.id, {
      seat: slot.playerIndex,
      name: slot.name,
      host,
      phase: room.phase,
      client: slot.client?.app ?? null,
    })
    return slot
  }

  /** Side-effect-free lookup: for the "already in a room" guards (no error is emitted here). */
  private findPlayer(ws: ClientSocket): { room: Room; slot: PlayerSlot } | null {
    const ctx = this.socketToPlayer.get(ws)
    if (!ctx) return null
    const room = this.rooms.get(ctx.code)
    const slot = room?.players.find((p) => p.id === ctx.playerId)
    return room && slot ? { room, slot } : null
  }

  private requirePlayer(ws: ClientSocket): { room: Room; slot: PlayerSlot } | null {
    const ctx = this.socketToPlayer.get(ws)
    if (!ctx) {
      this.sendError(ws, MpErrorCode.NotInRoom, 'Not in a room')
      return null
    }
    const room = this.rooms.get(ctx.code)
    const slot = room?.players.find((p) => p.id === ctx.playerId)
    if (!room || !slot) {
      this.socketToPlayer.delete(ws)
      this.sendError(ws, MpErrorCode.NotInRoom, 'Not in a room')
      return null
    }
    return { room, slot }
  }

  private firstOtherPlayer(room: Room, slot: PlayerSlot): PlayerSlot | null {
    return room.players.find((p) => p !== slot && p.connected) ?? room.players.find((p) => p !== slot) ?? null
  }

  private ref(slot: PlayerSlot) {
    return {
      id: slot.id, name: slot.name, host: slot.host, ready: slot.ready, connected: slot.connected,
      playerIndex: slot.playerIndex, ...(slot.profileId ? { profileId: slot.profileId } : {}),
    }
  }

  private snapshot(room: Room): RoomSnapshot {
    return {
      code: room.code,
      phase: room.phase,
      maxPlayers: room.maxPlayers,
      players: room.players.map((p) => ({ ...this.ref(p), eliminated: room.eliminated.has(p.id) })),
      chat: [...room.chat],
      name: room.name,
      league: room.league,
      targeting: room.targeting,
      locked: room.password !== null,
      canForceStart: room.forceStartArmed,
      // Block E4: how many spectators are watching (the lobby card shows «👁 N»).
      spectators: room.spectators.size,
      // Block E3 (bo4): the live series scoreboard, so a rejoining client can rebuild it mid-series.
      ...(room.league === 'bo4' && room.round > 0
        ? {
          series: {
            round: room.round,
            wins: this.seriesWinsMap(room),
            lines: this.seriesLinesMap(room),
            winsNeeded: MP_CONFIG.bo4WinsNeeded,
            maxRounds: MP_CONFIG.bo4MaxRounds,
          } satisfies RoomSeriesState,
        }
        : {}),
    }
  }

  private broadcastSnapshot(room: Room): void {
    this.broadcast(room, null, { type: ServerMsgType.RoomSnapshot, payload: { room: this.snapshot(room) } })
  }

  /** Send to every connected player of the room plus its spectators; `except` may be null. */
  private broadcast(room: Room, except: ClientSocket | null, msg: ServerMessage): void {
    for (const p of room.players) {
      if (p.connected && p.ws && p.ws !== except) this.send(p.ws, msg)
    }
    // Block E4: spectators watch the same relay stream read-only. `except` is always a player socket
    // (spectators send no relayed messages), so the guard never drops a spectator by accident.
    for (const s of room.spectators) {
      if (s !== except) this.send(s, msg)
    }
  }

  private send(ws: ClientSocket | null, msg: ServerMessage): void {
    if (!ws || ws.readyState !== WS_OPEN) return
    const data = JSON.stringify(msg)
    const counters = this.counters(ws)
    counters.msgsOut += 1
    counters.bytesOut += Buffer.byteLength(data)
    ws.send(data)
  }

  private sendError(ws: ClientSocket, code: MpErrorCode, message: string): void {
    this.send(ws, { type: ServerMsgType.Error, payload: { code, message } })
  }

  /** Protocol abuse: answer once, count, and drop the socket when the client keeps misbehaving. */
  private violate(ws: ClientSocket, error: MpErrorPayload): void {
    const ctx = this.socketToPlayer.get(ws)
    // Until now a protocol violation left no trace at all — the EX8H hunt had to guess that a
    // malformed report was even possible. A malformed `piece_lock` returns before the lock event,
    // so without this line the match log shows a step hole with no explanation.
    const n = (this.violations.get(ws) ?? 0) + 1
    this.violations.set(ws, n)
    console.warn(`[mp] protocol violation ${error.code}: ${error.message}${ctx ? ` room=${ctx.code} player=${ctx.playerId.slice(0, 8)}` : ''} (#${n})`)
    if (ctx) this.matchLog.event(ctx.code, 'protocol_violation', ctx.playerId, { code: error.code, message: error.message, violations: n })
    this.send(ws, { type: ServerMsgType.Error, payload: error })
    if (n >= MP_CONFIG.maxViolations) {
      this.onSocketClosed(ws)
      try { ws.terminate() } catch { /* already gone */ }
    }
  }

  private limiterKey(ws: ClientSocket): string {
    const ctx = this.socketToPlayer.get(ws)
    if (ctx) return `p:${ctx.playerId}`
    let key = this.preRoomKeys.get(ws)
    if (!key) {
      key = `s:${++this.preRoomSeq}`
      this.preRoomKeys.set(ws, key)
    }
    return key
  }

  private generateCode(): string {
    const { roomCodeAlphabet: alphabet, roomCodeLen: len } = MP_CONFIG
    for (let attempt = 0; attempt < 1000; attempt++) {
      let code = ''
      for (let i = 0; i < len; i++) {
        code += alphabet[randomInt(0, alphabet.length)]
      }
      if (!this.rooms.has(code)) return code
    }
    // Practically unreachable (millions of codes): fail loudly rather than collide silently.
    throw new Error('room code space exhausted')
  }
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

// ====== block E: league / targeting / lobby sanitizers ======

const LEAGUE_SET = new Set<string>(['heads_up', 'shortlist', 'bo4'])
const TARGETING_SET = new Set<string>(['top', 'all', 'random'])

/** Known league or null (unknown/missing values never reach a room). */
export function normalizeLeague(value: unknown): LeagueType | null {
  return typeof value === 'string' && LEAGUE_SET.has(value) ? (value as LeagueType) : null
}

/** Known targeting mode or null. */
export function normalizeTargeting(value: unknown): TargetingMode | null {
  return typeof value === 'string' && TARGETING_SET.has(value) ? (value as TargetingMode) : null
}

export const ROOM_NAME_MAX = 32

/** Room display name: control characters stripped, trimmed, capped. Empty result → caller's default. */
export function normalizeRoomName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, ROOM_NAME_MAX)
}

/** Room password: exactly 4 digits (GDD room card 🔒). */
export function isRoomPassword(raw: unknown): raw is string {
  return typeof raw === 'string' && /^\d{4}$/.test(raw)
}

/**
 * Profile id is an untrusted pseudonym, not a credential: keep the safe alphabet only, cap the
 * length, and drop anything too short to be one (the client module generates 36-char uuids).
 */
export function sanitizeProfileId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
  return clean.length >= 8 ? clean : undefined
}

const PIECE_TYPE_SET = new Set<string>(['I', 'O', 'T', 'S', 'Z', 'J', 'L'])

/** Shape-checks a reported lock and rebuilds a clean payload (never relay the raw object). */
/** The first field of a `piece_lock` report that failed the shape check, and what it carried. */
interface LockProblem {
  field: string
  value: string
  step?: number
  /** How the value was expected to look — turns "malformed" into something a maintainer can act on. */
  hint?: string
}

/**
 * Legal *origin* range for a piece in a given rotation, derived from the occupied cells rather than
 * from the bounding box. SRS keeps the box fixed (JLSTZ 3×3, I 4×4, O 2×2), so several rotations
 * have empty leading/trailing columns: a T in r1 occupies columns 1..2, hence `x = -1` puts its
 * cells at columns 0..1 — a perfectly legal placement that the previous fixed guard (`x ≥ 0`)
 * rejected as "malformed", and that is exactly how 5QBH lost a match it had not cheated in.
 * Geometry itself (out of bounds, overlap, support, bag order) stays the replay's job.
 */
export function originRange(pieceType: PieceType, rotation: number): { minX: number; maxX: number; minY: number; maxY: number } | null {
  const shape = PIECE_SHAPES[pieceType]?.[rotation]
  if (!shape) return null
  let minCol = Number.POSITIVE_INFINITY
  let maxCol = -1
  let minRow = Number.POSITIVE_INFINITY
  let maxRow = -1
  for (const [rowIdx, row] of shape.entries()) {
    for (const [colIdx, cell] of row.entries()) {
      if (!cell) continue
      if (colIdx < minCol) minCol = colIdx
      if (colIdx > maxCol) maxCol = colIdx
      if (rowIdx < minRow) minRow = rowIdx
      if (rowIdx > maxRow) maxRow = rowIdx
    }
  }
  if (maxCol < 0) return null
  return {
    minX: -minCol,
    maxX: GAME_CONFIG.boardWidth - 1 - maxCol,
    minY: -minRow,
    maxY: GAME_CONFIG.boardHeight - 1 - maxRow,
  }
}

/**
 * Shape check for an inbound `piece_lock`. Returns the clean lock, or the first offending field
 * with the value it carried: a rejected report and a lost report look identical in the log unless
 * we say *why* it was rejected — that missing answer is what made PRA4 (and before it EX8H)
 * unanswerable. The reason travels to the client too, so a player can tell us about it.
 */
export function sanitizeLock(payload: Partial<PieceLockPayload> | undefined): { lock: PieceLockPayload | null; problem?: LockProblem } {
  const show = (v: unknown): string => {
    if (v === undefined) return 'нет поля'
    if (v === null) return 'null'
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return `${v}`
    return Array.isArray(v) ? 'array' : typeof v
  }
  const rawStep = typeof payload?.globalStep === 'number' ? payload.globalStep : undefined
  const bad = (field: string, value: unknown, hint?: string): { lock: null; problem: LockProblem } =>
    ({ lock: null, problem: { field, value: show(value), ...(rawStep !== undefined ? { step: rawStep } : {}), ...(hint ? { hint } : {}) } })

  if (!payload || typeof payload !== 'object') return bad('payload', payload)
  const { globalStep, pieceType, x, y, rotation, linesCleared, nextType, garbageRows } = payload
  if (!Number.isInteger(globalStep) || (globalStep as number) < 1) return bad('globalStep', globalStep)
  if (typeof pieceType !== 'string' || !PIECE_TYPE_SET.has(pieceType)) return bad('pieceType', pieceType)
  if (!Number.isInteger(rotation) || (rotation as number) < 0 || (rotation as number) > 3) return bad('rotation', rotation)
  // Position: a shape check, not a geometry authority. The bounds come from the piece's occupied
  // cells (see `originRange`); a fixed `0 ≤ x ≤ 12` used to reject honest reports — 5QBH, `T r1 x=-1`.
  const where = originRange(pieceType as PieceType, rotation as number)
  if (!where) return bad('rotation', rotation, `для ${pieceType} нет такой формы`)
  if (!Number.isInteger(x)) return bad('x', x, `ожидалось целое ${where.minX}..${where.maxX} для ${pieceType} r${rotation}`)
  if ((x as number) < where.minX || (x as number) > where.maxX) {
    return bad('x', x, `для ${pieceType} r${rotation} origin x допустим ${where.minX}..${where.maxX} (клетки должны остаться в поле ${GAME_CONFIG.boardWidth})`)
  }
  if (!Number.isInteger(y)) return bad('y', y, `ожидалось целое ${where.minY}..${where.maxY} для ${pieceType} r${rotation}`)
  if ((y as number) < where.minY || (y as number) > where.maxY) {
    return bad('y', y, `для ${pieceType} r${rotation} origin y допустим ${where.minY}..${where.maxY} (поле ${GAME_CONFIG.boardHeight} рядов)`)
  }
  if (!Number.isInteger(linesCleared) || (linesCleared as number) < 0 || (linesCleared as number) > 4) return bad('linesCleared', linesCleared)
  if (nextType !== undefined && (typeof nextType !== 'string' || !PIECE_TYPE_SET.has(nextType))) return bad('nextType', nextType)
  // Garbage counter: a bounded monotonic integer. MatchState clamps it to rows it actually handed
  // out, so an inflated number cannot buy a cheater anything — a negative or fractional one can.
  if (garbageRows !== undefined && (!Number.isInteger(garbageRows) || (garbageRows as number) < 0 || (garbageRows as number) > 4096)) return bad('garbageRows', garbageRows)
  const clean: PieceLockPayload = {
    globalStep: globalStep as number,
    pieceType: pieceType as PieceType,
    x: x as number,
    y: y as number,
    rotation: rotation as number,
    linesCleared: linesCleared as number,
  }
  if (nextType !== undefined) clean.nextType = nextType as PieceType
  if (garbageRows !== undefined) clean.garbageRows = garbageRows as number
  if (payload.holdExtra === true) clean.holdExtra = true
  return { lock: clean }
}
