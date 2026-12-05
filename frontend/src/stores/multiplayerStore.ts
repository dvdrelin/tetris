// MP block C — the frontend room client. One WebSocket for the room lifecycle, one seeded
// GameEngine for the local match, and shadow boards rebuilt from relayed piece_lock messages.
// The protocol contract is shared (`@neon-tetris/shared`), so this file and the server cannot
// drift apart silently — tsc checks both sides of every message.
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import {
  ClientMsgType, ServerMsgType, MpErrorCode, ClientMessage, RoomSnapshot, RoomPlayerRef, GameStartPayload,
  MatchOverPayload, PlayerPieceLockPayload, PieceLockPayload, ChatMessagePayload, FastPhraseReceived, ServerMessage, MpErrorPayload,
  MP_CLIENT_PING_MS, normalizeRoomCode,
  PieceType, PIECE_SHAPES, buildPiece, BoardManager, GameEngine,
  GarbageAppliedPayload, OpponentDroppedPayload, SurrenderPayload, ConnTestAckPayload,
  RoomListItem, LeagueType, TargetingMode, loadProfileId, EliminationReason, TierId,
  RoundOverPayload, BreakStartPayload, RoomSeriesState, QueueStatusPayload, MatchFoundPayload, AfkWarningPayload,
} from '@neon-tetris/shared'
import { GameMode, GameOverReason } from '@neon-tetris/shared/domain/types'
import { AnyCommand, CommandType } from '@neon-tetris/shared/cqrs/commands'
import { GAME_CONFIG } from '@neon-tetris/shared/config/game-config'
import { GameStateDTO, CellStyle, CELL_COLORS } from './gameStore'

/**
 * Block E5: the player profile as the REST API serves it (GET /api/mp/profile). Mirrors the
 * backend's PlayerProfileRecord; `tier` is the snapshot id, but the UI derives the display tier from
 * `mmr` via tierForMmr so a stale snapshot can never contradict the rating.
 */
export interface MyProfileView {
  profileId: string
  name: string
  mmr: number
  rd: number
  sigma: number
  peakMmr: number
  exp: number
  level: number
  tier: TierId
  gamesPlayed: number
  wins: number
  totalLinesCleared: number
  /** Block G: lifetime counters (server-side; no UI yet — owner decision 7). */
  perfectClears: number
  totalAttacksSent: number
  totalAttacksNullified: number
  /** Block H: the best certified Match Score ever posted (UI in block I1). */
  bestScore: number
  lastMatchAt: string | null
}

const BOARD_WIDTH = GAME_CONFIG.boardWidth
const BOARD_HEIGHT = GAME_CONFIG.boardHeight

const TOKEN_KEY = 'nt_mp_rejoin'
const MATCH_KEY = 'nt_mp_match'

/** What one run of the room-side link test measured (all RTTs in ms, one-way impossible). */
export interface ConnTestReport {
  sent: number
  received: number
  lost: number
  minRtt: number | null
  avgRtt: number | null
  maxRtt: number | null
  /** Mean absolute deviation of the RTTs — the «дёрганье» part of a link. */
  jitter: number | null
  /** The server's own counters, carried by the last ack that came back. */
  server: ConnTestAckPayload | null
  at: number
}

interface StoredToken { code: string; token: string }
interface StoredMatch { seed: number; startTime: number; playerIndex: number; code: string }

/** Options of the create-room modal (block E): all optional, the server fills its defaults. */
export interface CreateRoomOptions {
  roomName?: string
  league?: LeagueType
  targeting?: TargetingMode
  password?: string
}

export interface ShadowBoard {
  board: number[][]
  nextType: PieceType | null
  linesCleared: number
  locks: number
  // Locks arrived while our socket was down — the picture lags; block D's step-gap fill fixes it.
  stale: boolean
}

function emptyGameState(): GameStateDTO {
  return {
    board: Array.from({ length: BOARD_HEIGHT }, () => Array(BOARD_WIDTH).fill(0)),
    boardWidth: BOARD_WIDTH,
    boardHeight: BOARD_HEIGHT,
    currentPiece: null,
    currentPos: null,
    currentRotation: null,
    nextQueue: [],
    holdType: null,
    canHold: true,
    score: 0,
    level: 1,
    linesCleared: 0,
    combo: 0,
    isRunning: false,
    isPaused: false,
    isGameOver: false,
    mode: GameMode.Arcade,
    overReason: null,
    ghostY: -1,
  }
}

/**
 * Rejoin state is stored per TAB (sessionStorage), not per profile (localStorage).
 * Two tabs of the same browser used to share one rejoin token: each reconnect rotated it on the
 * server, and the seat's owner was terminated — both windows then showed a dead seat, a chat that
 * went nowhere and a stale roster. A tab keeps its own token; a reload keeps the tab, so reload
 * rejoin still works, while a second tab can no longer hijack (or fight with) the first.
 */
const readJson = <T>(key: string): T | null => {
  try {
    const session = sessionStorage.getItem(key)
    if (session) return JSON.parse(session) as T
    // One-time migration for tabs created before this change.
    const legacy = localStorage.getItem(key)
    if (legacy) {
      sessionStorage.setItem(key, legacy)
      localStorage.removeItem(key)
      return JSON.parse(legacy) as T
    }
    return null
  } catch {
    return null
  }
}

const writeJson = (key: string, value: unknown): void => {
  try {
    sessionStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* private mode / quota: the match simply loses its rejoin ticket */
  }
}

const clearKey = (key: string): void => {
  try {
    sessionStorage.removeItem(key)
    localStorage.removeItem(key)
  } catch { /* nothing stored */ }
}

export const useMultiplayerStore = defineStore('multiplayer', () => {
  // ====== reactive room state ======
  const connected = ref(false)
  const room = ref<RoomSnapshot | null>(null)
  const myId = ref<string | null>(null)
  const lastError = ref<MpErrorPayload | null>(null)
  const lastEvent = ref<string | null>(null) // human line for toasts ("Гость вышел")
  const match = ref<GameStartPayload | null>(null)
  const matchOverInfo = ref<MatchOverPayload | null>(null)
  const lastPhrase = ref<FastPhraseReceived | null>(null) // fast-phrase toast, server-stamped
  // A seat lost its socket mid-match: who, and until when the server still counts a return.
  // The versus screen turns this into a banner — without it a crashed opponent looks like a
  // player who simply stopped moving.
  const dropNotice = ref<OpponentDroppedPayload | null>(null)
  // Why *this* client ended the match ('button' | 'topout' | 'reload'), so the result panel can
  // explain its own side instead of showing the opponent's point of view only.
  const myOverCause = ref<SurrenderPayload['cause'] | null>(null)
  // True once the server has rejected one of our reports (invalid_move → anticheat verdict).
  const invalidMoveSeen = ref(false)
  /** How many times the server asked us to retransmit lost `piece_lock` reports this match. */
  const resyncCount = ref(0)
  /**
   * Our own `piece_lock` report that the server refused to *parse* (`bad_request` with the field
   * that failed). Distinct from a rejected-but-understood move: re-sending it changes nothing, and
   * saying so out loud is what turns a three-second mystery forfeit into a reportable bug.
   */
  const lockRejected = ref<{ step: number; field: string; value: string; hint?: string } | null>(null)
  /**
   * Block E (shortlist/bo4): why *this* seat was eliminated from the running match, null while it
   * is still in. The versus screen turns this into an «выбыл» banner — the match keeps going for
   * the others, so the engine stops but the screen stays until the final verdict arrives.
   */
  const myEliminatedReason = ref<EliminationReason | null>(null)
  /** Block AFK (07_AFK_DETECTION): the server's targeted idle warning — the view shows it while it stands. */
  const afkWarning = ref<AfkWarningPayload | null>(null)
  /**
   * Block E3 (bo4): the live series scoreboard (rounds won / total lines per seat) plus the series
   * format (`winsNeeded`/`maxRounds`). Seeded from the room snapshot and kept current by
   * `round_over`/`break_start`; null outside a bo4 room.
   */
  const seriesState = ref<RoomSeriesState | null>(null)
  /** Block E3 (bo4): the most recent finished round's result (drives the «раунд окончен» flash). */
  const roundOverInfo = ref<RoundOverPayload | null>(null)
  /** Block E3 (bo4): the active between-rounds break — `nextRoundAt` drives the countdown. */
  const breakInfo = ref<BreakStartPayload | null>(null)
  /**
   * Block E4 (04_SPECTATOR_MODE.md): this connection is a spectator — it holds no seat, sends no
   * gameplay/chat, and renders every player's board read-only. Set when `spectate_room` is accepted
   * (the server's `spectator_welcome` confirms it) and cleared on leave/disconnect.
   */
  const spectatorMode = ref(false)
  /** Code of a room we were dropped from (stale/rotated ticket) — the join form names it. */
  const lostRoomCode = ref<string | null>(null)
  /** Result of the last room-side link test («Тест связи»), null until one has run. */
  const connTest = ref<ConnTestReport | null>(null)
  const connTestRunning = ref(false)
  const mpGameState = ref<GameStateDTO>(emptyGameState())
  const shadows = ref<Record<string, ShadowBoard>>({})
  // Block E: the public lobby list (GET /api/mp/rooms, polled while the lobby screen is open).
  const roomList = ref<RoomListItem[]>([])
  const lobbyError = ref<string | null>(null)
  // Block E5: this player's profile (tier/level/MMR), fetched for the lobby badge. Null before the
  // first fetch or for a player who has never been rated (the UI then shows the starting values).
  const myProfile = ref<MyProfileView | null>(null)
  // ====== block F: matchmaking (05_RATING §4) ======
  /**
   * The state of this socket's queue slot: null while not searching, `{state:'queued',waitedSec}`
   * while searching, `{state:'found',...}` once the scan formed a match (the popup takes over).
   */
  const queueState = ref<QueueStatusPayload | null>(null)
  /** The pre-match popup payload (§4.2): player cards with MMR + the confirmation window. */
  const matchFound = ref<MatchFoundPayload | null>(null)
  /** We confirmed the found match — the popup waits for the others (and the RoomCreated). */
  const matchConfirmed = ref(false)
  /** Local confirmation countdown in whole seconds (§4.2 «Подтверждение Ns»); 0 = lapsed. */
  const confirmLeft = ref(0)
  /** Whole seconds the local ticker added since the server's last `waitedSec`. */
  const queueElapsedSec = ref(0)

  // ====== non-reactive machinery ======
  let ws: WebSocket | null = null
  let engine: GameEngine | null = null
  const shadowBoards = new Map<string, BoardManager>()
  let pingTimer: ReturnType<typeof setInterval> | null = null
  // Link-test run state (see startConnTest).
  let connTestTimer: ReturnType<typeof setInterval> | null = null
  let connFinishTimer: ReturnType<typeof setTimeout> | null = null
  let connPending = new Map<number, number>() // seq → sent at (client clock)
  let connRtts: number[] = []
  let connLastAck: ConnTestAckPayload | null = null
  let startTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let lobbyPollTimer: ReturnType<typeof setInterval> | null = null
  let reconnectDelay = 1000
  let intentionalClose = false
  let clockOffset = 0 // serverTs - Date.now(); one-way estimate, ±RTT/2 (block D refines)
  /** RTT нашего же app-level ping/pong — кладётся в диагностику отчётов о ходе. */
  let pingSentAt = 0
  let appRttMs = 0
  // Garbage scheduled by the server, keyed to the synced clock.
  let garbageTimers: ReturnType<typeof setTimeout>[] = []
  // Locks that went out while the socket was down: retransmitted in order right after rejoin
  // so the server replay never sees a step gap.
  let unsentLocks: ClientMessage[] = []
  // Every lock this engine reported, newest last (bounded ring). When the server's replay is
  // missing a report it sends `resync_request`, and the missing steps are re-sent from here —
  // a lost UDP-era packet should not be punished as cheating.
  let reportedLocks: PieceLockPayload[] = []
  /** Steps whose report the server already refused to parse — never retransmit those. */
  /**
 * Наш билд уезжает серверу вместе с create/join/rejoin: тот пишет его в заголовок матча. Когда
 * разбор показывает странный кадр, вопрос «это старый фронт из фоновой вкладки или этот?» перестаёт
 * быть догадкой. В тестах сборочная константа отсутствует — там 'dev'.
 */
function clientInfo(): { app: string } {
  return { app: typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : 'dev' }
}

let rejectedSteps = new Set<number>()
  // Spawn/hold bookkeeping for the piece_lock holdExtra flag (see protocol.ts).
  let spawnedType: PieceType | null = null
  let awaitingSpawn = false
  let pendingHoldExtra = false

  const me = computed<RoomPlayerRef | null>(
    () => room.value?.players.find((p) => p.id === myId.value) ?? null,
  )
  const inMatch = computed(() => room.value?.phase === 'playing')

  // server effective time = local clock + offset (used for the aligned startTime)
  const serverNow = () => Date.now() + clockOffset

  // ====== WebSocket plumbing ======

  function wsUrl(): string {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    return `${proto}://${location.host}/ws`
  }

  function ensureConnected(): void {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return
    intentionalClose = false
    openSocket()
  }

  function openSocket(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    ws = new WebSocket(wsUrl())

    ws.onopen = () => {
      connected.value = true
      reconnectDelay = 1000
      if (pingTimer) clearInterval(pingTimer)
      pingTimer = setInterval(() => { pingSentAt = Date.now(); send({ type: ClientMsgType.Ping, payload: { clientTs: Date.now() } }) }, MP_CLIENT_PING_MS)
      // A page reload during a live room: take the seat back with the stored token.
      const stored = readJson<StoredToken>(TOKEN_KEY)
      if (stored) send({ type: ClientMsgType.RejoinRoom, payload: { code: stored.code, token: stored.token, client: clientInfo() } })
    }

    ws.onmessage = (ev: MessageEvent) => handleServerMessage(String(ev.data))

    ws.onclose = () => {
      connected.value = false
      // Block F: a dropped socket is out of the queue and out of any pending match (the server
      // removes both) — keep the local search state honest instead of spinning «ищем…» forever.
      clearMatchState()
      if (connTestRunning.value) finishConnTest() // every unanswered frame is now a loss
      if (pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
      }
      if (!intentionalClose) {
        reconnectTimer = setTimeout(openSocket, reconnectDelay)
        reconnectDelay = Math.min(8000, Math.round(reconnectDelay * 1.5))
      }
    }

    ws.onerror = () => { /* onclose follows and carries the retry logic */ }
  }

  function send(msg: ClientMessage): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg))
      return
    }
    // Locks produced during a socket outage are buffered (bounded) and retransmitted in order
    // right after a rejoin — the server replay requires strictly consecutive steps.
    if (msg.type === ClientMsgType.PieceLock && unsentLocks.length < 300) unsentLocks.push(msg)
  }

  function handleServerMessage(raw: string): void {
    let msg: ServerMessage
    try {
      msg = JSON.parse(raw) as ServerMessage
    } catch {
      return // the server never sends invalid JSON; a corrupted frame is unactionable
    }
    switch (msg.type) {
      case ServerMsgType.RoomCreated: {
        // Block F: a seated match replaces the search/popup — the ordinary room flow takes over.
        clearMatchState()
        room.value = msg.payload.room
        myId.value = msg.payload.playerId
        lostRoomCode.value = null
        writeJson(TOKEN_KEY, { code: msg.payload.room.code, token: msg.payload.token } satisfies StoredToken)
        lastError.value = null
        // Rejoin into a running match after a page reload: our engine state is gone for good
        // (no replay yet — block D), so the honest move is an immediate surrender.
        const storedMatch = readJson<StoredMatch>(MATCH_KEY)
        if (room.value.phase === 'playing') {
          if (engine) {
            // The engine survived the reconnect (tab stayed open): retransmit buffered locks,
            // keep playing.
            for (const m of unsentLocks) send(m)
            unsentLocks = []
            break
          }
          if (storedMatch && storedMatch.code === room.value.code) {
            // Honest and irreversible: the local board is gone, so the match cannot continue.
            // The cause rides to the server (the other seat reads "forfeit", not "сдался") and is
            // remembered locally so our own result panel can explain what happened.
            myOverCause.value = 'reload'
            send({ type: ClientMsgType.Surrender, payload: { cause: 'reload' } })
            clearKey(MATCH_KEY)
          }
        } else {
          resetMatchLocal()
        }
        break
      }
      case ServerMsgType.RoomSnapshot:
        room.value = msg.payload.room
        // Block E3 (bo4): the snapshot is the authoritative series scoreboard (and carries the
        // series format), so a rejoin or a round transition rebuilds the board from it.
        seriesState.value = msg.payload.room.series ?? null
        if (room.value.phase !== 'playing' && !matchOverInfo.value) resetMatchLocal()
        // The dropped seat came back — stop warning the players who are still in the match.
        if (dropNotice.value && msg.payload.room.players.every((p) => p.connected)) {
          dropNotice.value = null
        }
        break
      case ServerMsgType.PlayerJoined:
        lastEvent.value = `${msg.payload.player.name} зашёл`
        break
      case ServerMsgType.PlayerLeft:
        lastEvent.value = `${msg.payload.name} ${msg.payload.reason === 'disconnect_timeout' ? 'потерял связь' : 'вышел'}`
        break
      case ServerMsgType.ChatMessage:
        appendChat(msg.payload)
        break
      case ServerMsgType.FastPhrase:
        lastPhrase.value = msg.payload
        break
      case ServerMsgType.GameStart:
        // Block E4: a spectator gets the same clock/round message but never spins up a local engine —
        // it renders from the relay stream, so the match info only feeds the countdown/round display.
        if (spectatorMode.value) spectatorGameStart(msg.payload)
        else beginMatch(msg.payload)
        break
      case ServerMsgType.PieceLockedRelay:
        applyShadow(msg.payload)
        break
      case ServerMsgType.GarbageArrive:
        for (const a of msg.payload.arrivals) scheduleGarbage(a)
        break
      case ServerMsgType.GarbageApplied:
        applyShadowGarbage(msg.payload)
        break
      case ServerMsgType.OpponentDropped:
        dropNotice.value = msg.payload
        lastEvent.value = `${msg.payload.name} потерял связь`
        break
      case ServerMsgType.PlayerEliminated: {
        // Block E (shortlist/bo4): a seat is out of the running match. For us that means our board
        // is dead — stop the engine (a surrendered or anticheat-eliminated seat is still ticking) —
        // but keep the screen: the survivors play on and the final verdict is still coming.
        const p = msg.payload
        if (p.playerId === myId.value) {
          myEliminatedReason.value = p.reason
          afkWarning.value = null // block AFK: the warning is moot once the seat is out
          stopEngine()
        } else {
          lastEvent.value = `${p.name} выбыл`
        }
        break
      }
      case ServerMsgType.AfkWarning: {
        // Block AFK: a targeted warning to an idle seat — the view shows it until the seat acts,
        // the round restarts, or the second timeout puts the seat out.
        afkWarning.value = msg.payload
        break
      }
      case ServerMsgType.RoundOver: {
        // Block E3 (bo4): the round is over. Freeze our engine (this round's participation is done —
        // even the winner's board stops during the break) and keep the result + series score.
        const p = msg.payload
        roundOverInfo.value = p
        const base = seriesState.value
        seriesState.value = {
          round: p.round,
          wins: p.wins,
          lines: p.lines,
          winsNeeded: base?.winsNeeded ?? 0,
          maxRounds: base?.maxRounds ?? 0,
        }
        stopEngine()
        break
      }
      case ServerMsgType.BreakStart: {
        // Block E3 (bo4): between rounds — `nextRoundAt` drives the «следующий раунд через…» countdown.
        breakInfo.value = msg.payload
        break
      }
      case ServerMsgType.ResyncRequest: {
        // The server's replay is missing some of our own reports (a lock lost in transit). Hand
        // them back oldest-first from the ring; the sequence then continues normally. This is the
        // difference between "packet lost" and "cheating" — the match must survive the first.
        const missing = reportedLocks.filter(
          (l) => l.globalStep >= msg.payload.expectedStep && !rejectedSteps.has(l.globalStep),
        )
        for (const l of missing) send({ type: ClientMsgType.PieceLock, payload: l })
        resyncCount.value += 1
        break
      }
      case ServerMsgType.MatchOver:
        matchOverInfo.value = msg.payload
        dropNotice.value = null
        stopEngine()
        clearKey(MATCH_KEY)
        break
      case ServerMsgType.SpectatorWelcome: {
        // Block E4: the server admitted us as a spectator. Seed the room, the live boards (a
        // mid-match joiner sees the real stacks, not empty ones) and the match clock, then let the
        // relay stream take over. No engine, no seat, no token.
        spectatorMode.value = true
        room.value = msg.payload.room
        matchOverInfo.value = null
        breakInfo.value = null
        roundOverInfo.value = null
        dropNotice.value = null
        shadows.value = {}
        shadowBoards.clear()
        for (const b of msg.payload.boards) seedShadowBoard(b.playerId, b.board, b.linesCleared)
        seriesState.value = msg.payload.series ?? msg.payload.room.series ?? null
        const m = msg.payload.match
        match.value = m
          ? { seed: 0, startTime: m.startTime, playerIndex: -1, league: m.league, timeLimitSec: m.timeLimitSec, round: m.round }
          : null
        break
      }
      case ServerMsgType.QueueStatus: {
        // Block F (§4): the state of this socket's queue slot. `found` is immediately followed by
        // match_found (the popup takes over); a requeue after a collapsed match brings us back to
        // `queued` with the server's waited seconds — the local ticker restarts from them.
        queueState.value = msg.payload
        if (msg.payload.state === 'queued') {
          matchFound.value = null
          matchConfirmed.value = false
          stopConfirmCountdown()
          startQueueTimer()
        } else {
          stopQueueTimer()
        }
        break
      }
      case ServerMsgType.MatchFound:
        // Block F (§4.2): the pre-match popup — player cards with MMR + the confirm countdown.
        matchFound.value = msg.payload
        matchConfirmed.value = false
        stopQueueTimer()
        startConfirmCountdown(msg.payload.confirmSec)
        break
      case ServerMsgType.Pong:
        if (typeof msg.payload.serverTs === 'number') clockOffset = msg.payload.serverTs - Date.now()
        if (pingSentAt) appRttMs = Date.now() - pingSentAt
        break
      case ServerMsgType.ConnTestAck: {
        const sentAt = connPending.get(msg.payload.seq)
        if (sentAt === undefined) break // an ack for a frame we already gave up on
        connPending.delete(msg.payload.seq)
        connRtts.push(Date.now() - sentAt)
        connLastAck = msg.payload
        break
      }
      case ServerMsgType.Error: {
        lastError.value = msg.payload
        // The server ended the match because our own report failed its replay (block D anticheat).
        // Without this flag the result panel would only say "техническая победа соперника" and the
        // player never learns the server rejected a move.
        if (msg.payload.code === MpErrorCode.InvalidMove) invalidMoveSeen.value = true
        if (msg.payload.code === MpErrorCode.BadRequest && typeof msg.payload.step === 'number') {
          // The server could not parse our own report (PRA4: a `piece_lock` it refused to read).
          // The ring holds the very same bytes, so retransmitting only burns violation budget —
          // pull that step out of the ring and tell the player at once, instead of letting the
          // resync deadline close the match three seconds later without a word.
          const step = msg.payload.step
          const field = msg.payload.field ?? '?'
          const value = msg.payload.value ?? '?'
          rejectedSteps.add(step)
          reportedLocks = reportedLocks.filter((l) => l.globalStep !== step)
          lockRejected.value = { step, field, value, ...(msg.payload.hint ? { hint: msg.payload.hint } : {}) }
          lastEvent.value = `Сервер не смог разобрать ваш отчёт о ходе ${step}: ${field}=${value}. Матч будет закрыт — это ошибка приложения, не ваша.`
        }
        if (msg.payload.code === MpErrorCode.BadToken || msg.payload.code === MpErrorCode.RoomNotFound) {
          clearKey(TOKEN_KEY)
          // Our ticket no longer opens that room: another tab took the seat, the room was closed,
          // the server restarted. A roster we cannot act on is not a room — drop it and name the
          // code, so the join form explains the state instead of a silent, stale versus screen.
          if (room.value) {
            lostRoomCode.value = room.value.code
            room.value = null
            myId.value = null
            resetMatchLocal()
          }
        }
        break
      }
    }
  }

  function appendChat(m: ChatMessagePayload): void {
    if (!room.value) return
    room.value = { ...room.value, chat: [...room.value.chat, m].slice(-20) }
  }

  // ====== room-side link test («Тест связи») ======
  // A burst of `conn_test` frames the server answers one by one, so unanswered frames are losses
  // on *this* connection and the round trips are the real RTT (WS runs over TCP: a lost frame is
  // retransmitted by the OS and shows up as a spike, not as a hole — the jitter column is where
  // that damage is visible). The ack also carries the server's own counters, including its `ws`
  // protocol-ping stats: those pings do get lost on the wire, so that counter is true loss.

  function startConnTest(total = 12, everyMs = 150): void {
    clearConnTimers()
    connPending = new Map()
    connRtts = []
    connLastAck = null
    connTest.value = null
    connTestRunning.value = true
    let seq = 0
    const frame = () => {
      seq += 1
      const clientTs = Date.now()
      connPending.set(seq, clientTs)
      send({ type: ClientMsgType.ConnTest, payload: { seq, total, clientTs } })
    }
    frame()
    connTestTimer = setInterval(() => {
      if (seq >= total) {
        if (connTestTimer) clearInterval(connTestTimer)
        connTestTimer = null
        // Leave a window for the last acks to arrive before declaring them lost.
        connFinishTimer = setTimeout(finishConnTest, 1200)
        return
      }
      frame()
    }, everyMs)
  }

  function finishConnTest(): void {
    clearConnTimers()
    const r = connRtts
    const avg = r.length ? r.reduce((a, b) => a + b, 0) / r.length : null
    connTest.value = {
      sent: r.length + connPending.size,
      received: r.length,
      lost: connPending.size,
      minRtt: r.length ? Math.min(...r) : null,
      avgRtt: avg === null ? null : Math.round(avg),
      maxRtt: r.length ? Math.max(...r) : null,
      jitter: avg === null ? null : Math.round(r.reduce((a, b) => a + Math.abs(b - avg), 0) / r.length),
      server: connLastAck,
      at: Date.now(),
    }
    connTestRunning.value = false
    connPending = new Map()
  }

  function clearConnTimers(): void {
    if (connTestTimer) {
      clearInterval(connTestTimer)
      connTestTimer = null
    }
    if (connFinishTimer) {
      clearTimeout(connFinishTimer)
      connFinishTimer = null
    }
  }

  // ====== room actions ======

  function createRoom(name: string, opts: CreateRoomOptions = {}): void {
    send({
      type: ClientMsgType.CreateRoom,
      payload: {
        name,
        client: clientInfo(),
        profileId: loadProfileId(),
        ...(opts.roomName ? { roomName: opts.roomName } : {}),
        ...(opts.league ? { league: opts.league } : {}),
        ...(opts.targeting ? { targeting: opts.targeting } : {}),
        ...(opts.password ? { password: opts.password } : {}),
      },
    })
  }

  function joinRoom(code: string, name: string, password?: string): void {
    const c = normalizeRoomCode(code)
    if (!c) return
    send({
      type: ClientMsgType.JoinRoom,
      payload: {
        code: c,
        name,
        client: clientInfo(),
        profileId: loadProfileId(),
        ...(password ? { password } : {}),
      },
    })
  }

  /**
   * Block E4 (04_SPECTATOR_MODE.md): watch a room without taking a seat. The server replies with a
   * `spectator_welcome` (room state + live boards + clock) and then streams the relay events; until
   * then nothing changes locally, so the lobby stays put until the welcome flips `spectatorMode`.
   */
  function spectateRoom(code: string, name: string, password?: string): void {
    const c = normalizeRoomCode(code)
    if (!c) return
    send({
      type: ClientMsgType.SpectateRoom,
      payload: {
        code: c,
        name,
        client: clientInfo(),
        ...(password ? { password } : {}),
      },
    })
  }

  function setReady(ready: boolean): void {
    send({ type: ClientMsgType.SetReady, payload: { ready } })
  }

  /** Block E (GDD §3.3): the host starts anyway once the ready-check window has lapsed. */
  function forceStart(): void {
    send({ type: ClientMsgType.ForceStart })
  }

  // ====== block F: matchmaking actions (05_RATING §4) ======

  let queueTimer: ReturnType<typeof setInterval> | null = null
  let confirmTimer: ReturnType<typeof setInterval> | null = null

  function stopQueueTimer(): void {
    if (queueTimer) {
      clearInterval(queueTimer)
      queueTimer = null
    }
  }

  function stopConfirmCountdown(): void {
    if (confirmTimer) {
      clearInterval(confirmTimer)
      confirmTimer = null
    }
  }

  /** The «ищем… Ns» ticker: one whole second per second, from the server's waitedSec. */
  function startQueueTimer(): void {
    stopQueueTimer()
    queueElapsedSec.value = 0
    queueTimer = setInterval(() => {
      queueElapsedSec.value += 1
    }, 1000)
  }

  /**
   * The pre-match confirmation countdown (§4.2). When it lapses without our confirmation the
   * server has already collapsed the match and sends no word for it — the state resets locally.
   * A confirmed seat is spared: its RoomCreated is on the way and clears everything anyway.
   */
  function startConfirmCountdown(sec: number): void {
    stopConfirmCountdown()
    confirmLeft.value = Math.max(0, Math.floor(sec))
    confirmTimer = setInterval(() => {
      confirmLeft.value -= 1
      if (confirmLeft.value > 0) return
      stopConfirmCountdown()
      if (!matchConfirmed.value) clearMatchState()
    }, 1000)
  }

  /**
   * Block F: reset the whole search/popup state without a wire message — the server side is
   * already gone (socket closed, match collapsed, seat taken).
   */
  function clearMatchState(): void {
    queueState.value = null
    matchFound.value = null
    matchConfirmed.value = false
    stopQueueTimer()
    stopConfirmCountdown()
    queueElapsedSec.value = 0
    confirmLeft.value = 0
  }

  /**
   * Block F (§4): enter the matchmaking queue of a league. The profileId rides along (the server
   * admits only profiled clients and reads MMR/RD from its store, never from the wire); the lobby
   * shows «ищем… Ns» until the server answers with queue_status / match_found.
   */
  function joinQueue(name: string, league: LeagueType, targeting?: TargetingMode): void {
    if (queueState.value || matchFound.value) return // already searching (the button hides anyway)
    clearMatchState()
    send({
      type: ClientMsgType.QueueJoin,
      payload: {
        league,
        name,
        profileId: loadProfileId(),
        client: clientInfo(),
        ...(targeting ? { targeting } : {}),
      },
    })
    queueState.value = { state: 'queued', waitedSec: 0 }
    startQueueTimer()
  }

  /** Block F: cancel the search — out of the queue, the status strip disappears. */
  function leaveQueue(): void {
    send({ type: ClientMsgType.QueueLeave })
    clearMatchState()
  }

  /** Block F (§4.2): confirm the found match. The popup stays until the room seats us. */
  function confirmMatch(): void {
    if (!matchFound.value || matchConfirmed.value) return
    send({ type: ClientMsgType.QueueConfirm })
    matchConfirmed.value = true
  }

  /** Block F (§4.2): decline — the server drops us from the search and requeues the rest. */
  function declineMatch(): void {
    if (!matchFound.value) return
    send({ type: ClientMsgType.QueueDecline })
    clearMatchState()
  }

  /** Block F: «ищем… Ns» — the server's waited seconds plus the local ticker since the ack. */
  const queueWaitedSec = computed(() => (queueState.value?.waitedSec ?? 0) + queueElapsedSec.value)

  // ====== lobby list (block E): REST polling — browsing needs no room connection ======

  async function loadRooms(league?: LeagueType): Promise<void> {
    try {
      const qs = league ? `?league=${encodeURIComponent(league)}` : ''
      const res = await fetch(`/api/mp/rooms${qs}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as { rooms?: RoomListItem[] }
      roomList.value = Array.isArray(data.rooms) ? data.rooms : []
      lobbyError.value = null
    } catch (err) {
      // Same degradation pattern as the leaderboard store: the last known list stays on screen,
      // the failure is stated explicitly, and it goes to the warn channel (E2E watches errors).
      lobbyError.value = err instanceof Error ? err.message : 'сеть недоступна'
      console.warn(`Could not load room list: ${lobbyError.value}`)
    }
  }

  function startLobbyPolling(league?: LeagueType, intervalMs = 3000): void {
    stopLobbyPolling()
    void loadRooms(league)
    lobbyPollTimer = setInterval(() => void loadRooms(league), intervalMs)
  }

  function stopLobbyPolling(): void {
    if (lobbyPollTimer) {
      clearInterval(lobbyPollTimer)
      lobbyPollTimer = null
    }
  }

  /**
   * Block E5: fetch this player's profile (own tier/level/MMR) for the lobby badge. Best-effort: a
   * failure leaves the previous value (or null) on screen, mirroring the room-list degradation.
   */
  async function fetchProfile(): Promise<void> {
    try {
      const profileId = loadProfileId()
      const res = await fetch(`/api/mp/profile?profileId=${encodeURIComponent(profileId)}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as { profile?: MyProfileView | null }
      myProfile.value = data.profile ?? null
    } catch (err) {
      console.warn(`Could not load profile: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function sendChat(text: string): void {
    const clean = text.trim()
    if (clean) send({ type: ClientMsgType.Chat, payload: { text: clean } })
  }

  function sendFastPhrase(text: string): void {
    const clean = text.trim()
    if (clean) send({ type: ClientMsgType.FastPhrase, payload: { text: clean } })
  }

  function surrender(cause: SurrenderPayload['cause'] = 'button'): void {
    myOverCause.value = cause
    send({ type: ClientMsgType.Surrender, payload: { cause } })
  }

  function leaveRoom(): void {
    send({ type: ClientMsgType.LeaveRoom })
    clearKey(TOKEN_KEY)
    clearKey(MATCH_KEY)
    room.value = null
    myId.value = null
    // Block E4: a spectator leaving drops the watch mode too (the server removes the socket from
    // the room's watcher set on LeaveRoom / close).
    spectatorMode.value = false
    matchOverInfo.value = null
    // Block E3 (bo4): drop the series scoreboard/flash/break so the next room starts clean.
    seriesState.value = null
    roundOverInfo.value = null
    breakInfo.value = null
    resetMatchLocal()
  }

  function disconnect(): void {
    intentionalClose = true
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (ws) ws.close()
    ws = null
    connected.value = false
    // Block F: an intentional leave ends the search too (the server drops the queue entry on close).
    clearMatchState()
  }

  // ====== match: local seeded engine + shadow boards ======

  function beginMatch(p: GameStartPayload): void {
    // Reset first (it clears `match`!), then arm the new match.
    matchOverInfo.value = null
    shadows.value = {}
    shadowBoards.clear()
    dropNotice.value = null
    myOverCause.value = null
    invalidMoveSeen.value = false
    resyncCount.value = 0
    reportedLocks = [] // the ring is per match: step numbers restart at 1
    rejectedSteps = new Set()
    lockRejected.value = null
    myEliminatedReason.value = null
    afkWarning.value = null // block AFK: a fresh round starts with a fresh tolerance
    // Block E3 (bo4): a fresh round (or match) begins — clear the previous round's flash and the
    // between-rounds break; the snapshot that follows carries the up-to-date series scoreboard.
    breakInfo.value = null
    roundOverInfo.value = null
    if (p.round != null && seriesState.value) {
      seriesState.value = { ...seriesState.value, round: p.round }
    }
    resetMatchLocal()
    match.value = p
    writeJson(MATCH_KEY, {
      seed: p.seed, startTime: p.startTime, playerIndex: p.playerIndex, code: room.value?.code ?? '',
    } satisfies StoredMatch)

    engine = new GameEngine(
      {
        onStateChange: () => {
          // The first state change after a spawn names the hand piece — the lock payload
          // compares against it to decide whether this step involved hold.
          if (awaitingSpawn) {
            spawnedType = engine?.getGameState().currentPiece?.type ?? null
            awaitingSpawn = false
          }
          updateLocalState()
        },
        onPieceLocked: (info) => {
          const state = engine?.getGameState()
          const payload: PieceLockPayload = {
            globalStep: info.globalStep,
            pieceType: info.pieceType,
            x: info.x,
            y: info.y,
            rotation: info.rotation,
            linesCleared: info.linesCleared,
            nextType: state?.nextQueue[0],
            // hold on an EMPTY slot pulled an extra bag piece this step (the only kind the
            // server mirror cannot infer from piece identity alone):
            holdExtra: pendingHoldExtra || undefined,
            // How many garbage rows this engine has absorbed so far — the server's replay
            // applies exactly this many of the rows it handed out, so its board matches ours.
            garbageRows: engine?.getGarbageRowsApplied() ?? 0,
            // Диагностика для разбора матча (сервер её не проверяет): чем был след поворотов и в
            // каком состоянии были наши очереди перевыдачи в этот момент.
            ...(info.trace ? { trace: info.trace } : {}),
            // Зеркало хола на момент лока: сервер сравнивает его со своим учётом колоды и пишет
            // рассогласование отдельно — это ловит нашу же ошибку в `holdExtra`.
            held: info.heldType ?? null,
            // Метка наших часов: сервер по ней и по clockOffset считает в одну сторону пути.
            sentAt: Date.now(),
            diag: {
              ring: reportedLocks.length,
              unsent: unsentLocks.length,
              resync: resyncCount.value,
              clockOffsetMs: clockOffset,
              ...(appRttMs ? { rttMs: appRttMs } : {}),
            },
          }
          // Ring of everything reported: `resync_request` re-sends the missing steps from here.
          reportedLocks.push(payload)
          if (reportedLocks.length > 80) reportedLocks.shift()
          send({ type: ClientMsgType.PieceLock, payload })
          pendingHoldExtra = false
          awaitingSpawn = true
        },
        // In a match, topping out is the loss signal: report it (with the cause, so the other
        // seat reads "развалился" rather than "сдался"); the server answers match_over, which
        // stops the engine and shows the results panel.
        onGameOver: () => {
          if (inMatch.value) surrender('topout')
        },
      },
      { seed: p.seed },
    )

    if (startTimer) clearTimeout(startTimer)
    const wait = Math.max(0, p.startTime - serverNow())
    startTimer = setTimeout(() => {
      awaitingSpawn = true // the very first spawn names the initial hand piece
      engine?.handleCommand({ type: CommandType.StartGame, payload: { mode: GameMode.Arcade } })
      updateLocalState()
    }, wait)
  }

  function mpHandleCommand(cmd: AnyCommand): void {
    if (!engine) return
    // A hold press while the slot is empty is the "extra bag pull" the server mirror must know
    // about (flag rides the next piece_lock).
    if (cmd.type === CommandType.HoldPiece && engine.getGameState().holdType === null) {
      pendingHoldExtra = true
    }
    engine.handleCommand(cmd)
    updateLocalState()
  }

  function mpTick(dtMs: number): void {
    if (!engine) return
    engine.handleCommand({ type: CommandType.Tick, payload: { dt: dtMs } })
  }

  function updateLocalState(): void {
    if (!engine) return
    const s = engine.getGameState()
    mpGameState.value = {
      board: s.board.map((row) => row.map((cell) => cell.value)),
      boardWidth: s.boardWidth,
      boardHeight: s.boardHeight,
      currentPiece: s.currentPiece ? { type: s.currentPiece.type, shape: s.currentPiece.shape, colors: s.currentPiece.colors } : null,
      currentPos: s.currentPos,
      currentRotation: s.currentRotation,
      nextQueue: [...s.nextQueue],
      holdType: s.holdType,
      canHold: s.canHold,
      score: s.score,
      level: s.level,
      linesCleared: s.linesCleared,
      combo: s.combo,
      isRunning: s.isRunning,
      isPaused: s.isPaused,
      isGameOver: s.isGameOver,
      mode: s.mode,
      overReason: engine.getOverReason(),
      ghostY: engine.getGhostY(),
    }
  }

  function stopEngine(): void {
    if (startTimer) {
      clearTimeout(startTimer)
      startTimer = null
    }
    for (const t of garbageTimers) clearTimeout(t)
    garbageTimers = []
    if (engine) {
      engine.stop()
      engine = null
    }
    updateLocalState()
  }

  /** One server-scheduled garbage arrival → InsertGarbage on the synced clock. */
  function scheduleGarbage(a: { rows: number[][]; applyAt: number }): void {
    const delay = Math.max(0, a.applyAt - serverNow())
    const timer = setTimeout(() => {
      if (engine && mpGameState.value.isRunning && !mpGameState.value.isGameOver) {
        mpHandleCommand({ type: CommandType.InsertGarbage, payload: { rows: a.rows } })
      }
    }, delay)
    garbageTimers.push(timer)
  }

  function resetMatchLocal(): void {
    stopEngine()
    match.value = null
    shadows.value = {}
    shadowBoards.clear()
    unsentLocks = []
    spawnedType = null
    awaitingSpawn = false
    pendingHoldExtra = false
    lastPhrase.value = null
    dropNotice.value = null
    myEliminatedReason.value = null
    afkWarning.value = null // block AFK
    mpGameState.value = emptyGameState()
  }

  /**
   * Rebuild an opponent board from relayed locks: place the reported piece (type + rotation at
   * x/y) into a local BoardManager, then collapse completed lines — the same primitives the
   * engine uses, so the picture is cell-exact for locks we actually received.
   */
  function applyShadow(p: PlayerPieceLockPayload): void {
    if (!p.playerId || p.playerId === myId.value) return
    let mgr = shadowBoards.get(p.playerId)
    if (!mgr) {
      mgr = new BoardManager(BOARD_WIDTH, BOARD_HEIGHT)
      shadowBoards.set(p.playerId, mgr)
    }
    const lock = p.lock
    const shape = PIECE_SHAPES[lock.pieceType]?.[lock.rotation]
    if (shape) {
      mgr.setCells(buildPiece(lock.pieceType, shape), { x: lock.x, y: lock.y })
      mgr.clearLines()
    }
    const prev = shadows.value[p.playerId]
    shadows.value = {
      ...shadows.value,
      [p.playerId]: {
        board: mgr.getSnapshot(),
        nextType: lock.nextType ?? null,
        linesCleared: (prev?.linesCleared ?? 0) + lock.linesCleared,
        locks: (prev?.locks ?? 0) + 1,
        stale: prev?.stale ?? false,
      },
    }
  }

  /**
   * The garbage an opponent has just absorbed, applied to their shadow board before the lock that
   * rides on top of it. Shadow boards are otherwise rebuilt from locks alone, so without this the
   * opponent's glass would show a clean floor under a stack that actually sits on attack rows.
   * Rows arrive in the same encoding the server sent them to the victim (each group bottom-to-top).
   */
  function applyShadowGarbage(p: GarbageAppliedPayload): void {
    if (!p.playerId || p.playerId === myId.value || !Array.isArray(p.groups)) return
    let mgr = shadowBoards.get(p.playerId)
    if (!mgr) {
      mgr = new BoardManager(BOARD_WIDTH, BOARD_HEIGHT)
      shadowBoards.set(p.playerId, mgr)
    }
    for (const rows of p.groups) {
      if (Array.isArray(rows) && rows.length) mgr.insertGarbageRows(rows)
    }
    const prev = shadows.value[p.playerId]
    shadows.value = {
      ...shadows.value,
      [p.playerId]: {
        board: mgr.getSnapshot(),
        nextType: prev?.nextType ?? null,
        linesCleared: prev?.linesCleared ?? 0,
        locks: prev?.locks ?? 0,
        stale: prev?.stale ?? false,
      },
    }
  }

  function cellColor(value: number): CellStyle {
    return CELL_COLORS[value] ?? CELL_COLORS[0]
  }

  /**
   * Block E4: seed one player's shadow board from the server's authoritative board state (the
   * `spectator_welcome` boards). A spectator joining mid-match would otherwise watch an empty glass
   * fill up from now on; this puts the real stack in place, and the relay stream keeps it current.
   */
  function seedShadowBoard(playerId: string, grid: number[][], linesCleared: number): void {
    if (!playerId || !Array.isArray(grid)) return
    let mgr = shadowBoards.get(playerId)
    if (!mgr) {
      mgr = new BoardManager(BOARD_WIDTH, BOARD_HEIGHT)
      shadowBoards.set(playerId, mgr)
    }
    mgr.reset()
    for (let y = 0; y < grid.length; y++) {
      const row = grid[y]
      if (!Array.isArray(row)) continue
      for (let x = 0; x < row.length; x++) {
        const v = row[x]
        if (v) mgr.setCell(x, y, v, true)
      }
    }
    shadows.value = {
      ...shadows.value,
      [playerId]: {
        board: mgr.getSnapshot(),
        nextType: null,
        linesCleared,
        locks: 0,
        stale: false,
      },
    }
  }

  /**
   * Block E4: a spectator's `game_start`. No engine is spun up (the spectator never plays) — the
   * payload only feeds the countdown/round display. A fresh round begins with empty boards, which
   * the relay stream refills, so the shadow boards are cleared here (correct for round transitions;
   * a no-op when the welcome already seeded nothing, e.g. joining in the lobby).
   */
  function spectatorGameStart(p: GameStartPayload): void {
    matchOverInfo.value = null
    match.value = p
    shadows.value = {}
    shadowBoards.clear()
    breakInfo.value = null
    roundOverInfo.value = null
    if (p.round != null && seriesState.value) {
      seriesState.value = { ...seriesState.value, round: p.round }
    }
  }

  // A toast helper: views read these refs and clear them once displayed.
  function clearNotice(): void {
    lastError.value = null
    lastEvent.value = null
  }

  return {
    connected, room, myId, lastError, lastEvent, match, matchOverInfo, mpGameState, shadows,
    dropNotice, myOverCause, invalidMoveSeen, resyncCount, lockRejected, lostRoomCode, connTest, connTestRunning, startConnTest,
    myEliminatedReason, afkWarning,
    seriesState, roundOverInfo, breakInfo,
    roomList, lobbyError, loadRooms, startLobbyPolling, stopLobbyPolling,
    myProfile, fetchProfile,
    queueState, matchFound, matchConfirmed, confirmLeft, queueWaitedSec,
    joinQueue, leaveQueue, confirmMatch, declineMatch,
    me, inMatch, serverNow,
    spectatorMode,
    ensureConnected, createRoom, joinRoom, spectateRoom, setReady, forceStart, sendChat, sendFastPhrase, lastPhrase, surrender, leaveRoom, disconnect,
    mpHandleCommand, mpTick, clearNotice, cellColor,
    // test seam: feeds one raw server frame through the real message handler
    __handleServerMessage: handleServerMessage,
  }
})
