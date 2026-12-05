// Multiplayer wire protocol (MP block B). Discriminated unions shared by backend and frontend:
// both sides get compile-time exhaustiveness over the same vocabulary. The event names follow
// GDD §2.3 (game_start / piece_lock / game_over...) extended with the MVP room lifecycle
// (create/join/rejoin/ready/chat/surrender) — this supersedes the seven-type sketch in
// docs/PHASE3_MULTIPLAYER.md.
import { PieceType } from '../domain/types';
import type { PieceTrace } from '../engine/game-engine';
import type { TierId } from '../domain/rating';

// ===== Block E: leagues, targeting, lobby =====

/**
 * Room league (GDD §3.1). `heads_up` is the 1v1 MVP mode; `shortlist` (4-player last-man-standing)
 * and `bo4` (round series, first to 3 round wins) arrive with block E. The wire value is carried in
 * `game_start` and the room snapshot so every client knows which rules the room plays under.
 */
export type LeagueType = 'heads_up' | 'shortlist' | 'bo4'

/** Attack targeting (GDD §1.3). Heads-up is always `top` — there is only one opponent. */
export type TargetingMode = 'top' | 'all' | 'random'

// ===== Client → Server =====

export enum ClientMsgType {
  CreateRoom = 'create_room',
  JoinRoom = 'join_room',
  RejoinRoom = 'rejoin_room',
  SetReady = 'set_ready',
  LeaveRoom = 'leave_room',
  Chat = 'chat',
  FastPhrase = 'fast_phrase',
  Surrender = 'surrender',
  PieceLock = 'piece_lock', // handled (validated) from block D; the server accepts it once playing
  Ping = 'ping',            // app-level keepalive + clock offset (browser WS has no protocol ping)
  ConnTest = 'conn_test',   // room-side link probe: the server acks each frame, client counts losses
  /** Block E: host starts anyway after the ready-check timeout (GDD §3.3). */
  ForceStart = 'force_start',
  /** Block E4: watch a room without taking a seat (04_SPECTATOR_MODE.md). Read-only. */
  SpectateRoom = 'spectate_room',
  /** Block F (05_RATING §4): enter the matchmaking queue of a league. */
  QueueJoin = 'queue_join',
  /** Block F: leave the queue (cancel the search). */
  QueueLeave = 'queue_leave',
  /** Block F: confirm the proposed match (pre-match popup, §4.2). */
  QueueConfirm = 'queue_confirm',
  /** Block F: decline the proposed match — the rest return to the queue. */
  QueueDecline = 'queue_decline',
}

/**
 * What build of the frontend opened this socket. Logged with the seat, so a weird report can be
 * placed on a specific client build instead of argued about (a "malformed payload from an old tab"
 * hypothesis used to be unanswerable).
 */
export interface ClientInfoPayload {
  /** Deployed frontend version (build stamp), e.g. `2.26.11.4209a02`. */
  app?: string;
}

export interface CreateRoomPayload {
  name: string;
  /** MVP heads-up is 1v1; 2 keeps the door open for 4-player rooms later (GDD §3). */
  maxPlayers?: number;
  /** Block E: the room's display name (host-set, ≤32 chars). Server default: `Комната <code>`. */
  roomName?: string;
  /** Block E: league the room plays under. Default `heads_up`; shortlist/bo4 rooms wait for their rules. */
  league?: LeagueType;
  /** Block E: attack targeting for 4-player rooms. Heads-up forces `top` (GDD §1.3). */
  targeting?: TargetingMode;
  /** Block E: optional 4-digit password (GDD room card 🔒). Never sent back to clients. */
  password?: string;
  /** Block E: the joiner's persistent anonymous profile id (localStorage), for ratings later. */
  profileId?: string;
  client?: ClientInfoPayload;
}

export interface JoinRoomPayload {
  /** Room code as shown to the host (case-insensitive on the wire, normalized by the server). */
  code: string;
  name: string;
  /** Block E: required only when the room was created with a password. */
  password?: string;
  /** Block E: the joiner's persistent anonymous profile id. */
  profileId?: string;
  client?: ClientInfoPayload;
}

export interface RejoinRoomPayload {
  code: string;
  /** Rejoin token issued on the original join (block C stores it for reconnects). */
  token: string;
  client?: ClientInfoPayload;
}

/**
 * Block E4 (04_SPECTATOR_MODE.md): watch a room without a seat. The server admits the connection
 * as a spectator (capped per room, password-gated like players) and streams the same relay events
 * players get — but the spectator can send no gameplay and no chat.
 */
export interface SpectateRoomPayload {
  code: string;
  /** Display name for the spectator (logged only; spectators hold no seat). */
  name?: string;
  /** Required only when the room was created with a password. */
  password?: string;
  client?: ClientInfoPayload;
}

/**
 * Block F (05_RATING §4): enter the matchmaking queue of a league. The queue admits only clients
 * that carry a `profileId` (the client always generates one, block E1): the MMR/RD used for
 * matching are read from the profile store, never trusted from the wire. `targeting` is a
 * *preference* and does not split the queue (§4.3): when the match forms, the room takes the
 * preference of the first player in the queue.
 */
export interface QueueJoinPayload {
  /** League to search in. Default `heads_up`; an unknown value is rejected. */
  league?: LeagueType;
  /** Attack-targeting preference (shortlist/bo4 rooms); heads-up is always `top`. */
  targeting?: TargetingMode;
  /** The joiner's persistent anonymous profile id — required (ratings key on it). */
  profileId?: string;
  /** Display name for the match-found cards (sanitized server-side). */
  name?: string;
  client?: ClientInfoPayload;
}

export interface SetReadyPayload {
  ready: boolean;
}

export interface ChatPayload {
  text: string;
}

export interface SurrenderPayload {
  /**
   * Why this client ended its own side of the match. The server turns it into the `match_over`
   * reason, so the *other* seat learns what actually happened instead of guessing:
   *  - 'button': the player pressed «Сдаться»;
   *  - 'topout': the local engine died (block-out / garbage pushed the stack off the top);
   *  - 'reload': the page reloaded mid-match and the local board state is gone for good.
   */
  cause?: 'button' | 'topout' | 'reload';
}

// Mirrors PieceLockInfo from the engine: what the client's engine observed at the lock.
// The server's replay (block D) compares its own onPieceLocked payload against this.
export interface PieceLockPayload {
  globalStep: number;
  pieceType: PieceType;
  x: number;
  y: number;
  rotation: number;
  linesCleared: number;
  /** Visual-only: the piece this player will spawn next (opponent panels). Never affects rules. */
  nextType?: PieceType;
  /**
   * Hold accounting for the server replay: this step the player hit hold while the hold slot
   * was EMPTY — the engine pulled one extra bag piece to keep the hand filled, so the server
   * must consume one extra pull from its seeded bag. (Swaps with a filled slot need no flag:
   * the locked piece then equals the server's remembered `held` piece.)
   */
  holdExtra?: boolean;
  /**
   * How many garbage rows this player has already inserted into their own board since the match
   * started (monotonic counter). The server *schedules* garbage but cannot see which arrivals the
   * client actually absorbed; without this counter the replay board is missing rows the real
   * board has, and every honest lock resting on that garbage then fails the support/line checks.
   * The server applies exactly this many of the arrivals it had handed out, in FIFO order.
   */
  garbageRows?: number;
  /**
   * Как фигура попала в это место (спавн, число сдвигов, повороты с индексами SRS-киков). Сервер
   * ничего по этому не проверяет — только пишет в лог матча: разбор «почему x=-1?» перестаёт быть
   * гаданием, когда видно, каким киком фигура доехала до стены.
   */
  trace?: PieceTrace;
  /**
   * Что лежало в слоте hold в момент лока. Сервер держит своё зеркало колоды/хола; сравнение двух
   * зеркал — единственный способ заметить, что наша букинг-логика `holdExtra` ошиблась (это ломает
   * учёт колоды, а значит и все последующие вердикты реплея).
   */
  held?: PieceType | null;
  /** Метка времени клиента (его часы): по ней видно, сколько кадр шёл в одну сторону. */
  sentAt?: number;
  /**
   * Самочувствие клиента в момент отчёта (его кольца перевыдачи, эпизоды ресинхрона, расхождение
   * часов, измеренный им RTT). Правила сервера это не касается — это объяснение уже случившегося.
   */
  diag?: ClientDiagPayload;
}

/** Клиентская диагностика рядом с отчётом о ходе. Всё необязательное: старый фронт молчит. */
export interface ClientDiagPayload {
  /** Сколько своих ходов клиент держит для перевыдачи. */
  ring?: number;
  /** Сколько ходов не отправлено (сокет лежал). */
  unsent?: number;
  /** Эпизодов мягкого ресинхрона в этом матче. */
  resync?: number;
  /** Смещение клиентских часов относительно серверных, мс. */
  clockOffsetMs?: number;
  /** RTT приложения по нашим ping/pong, мс. */
  rttMs?: number;
}

export interface PingPayload {
  /** Client clock reading echoed back in `pong` so the client can estimate RTT and offset. */
  clientTs?: number;
}

/**
 * One frame of a room-side link test. The server answers every frame with `conn_test_ack`, so the
 * client's unanswered frames are the losses on this connection — the same way `ping` measures it,
 * but in a burst with a report the player can read.
 */
export interface ConnTestPayload {
  seq: number;
  total: number;
  clientTs: number;
}

/** Transport-level counters the server keeps for this socket (the `ws` heartbeat, not the game). */
export interface ConnTransportStats {
  /** Protocol pings the server sent since the connection opened. */
  pingsSent: number;
  /** Pings whose pong never came before the next ping was due — real transport loss. */
  pingsLost: number;
  /** Last measured ping→pong round trip on this socket, ms. */
  lastPongRttMs: number | null;
}

export interface ConnTestAckPayload {
  seq: number;
  clientTs: number;
  serverTs: number;
  /** Which seat answered: the client checks the test really ran on its own connection. */
  playerId: string | null;
  /**
   * Application frames the server received from / sent to this socket since it opened, read at the
   * moment the answer was prepared — so the ack being read does not count itself yet.
   */
  msgsIn: number;
  msgsOut: number;
  bytesIn: number;
  bytesOut: number;
  transport: ConnTransportStats;
}

export type ClientMessage =
  | { type: ClientMsgType.CreateRoom; payload?: CreateRoomPayload }
  | { type: ClientMsgType.JoinRoom; payload: JoinRoomPayload }
  | { type: ClientMsgType.RejoinRoom; payload: RejoinRoomPayload }
  | { type: ClientMsgType.SetReady; payload: SetReadyPayload }
  | { type: ClientMsgType.LeaveRoom; payload?: Record<string, never> }
  | { type: ClientMsgType.Chat; payload: ChatPayload }
  | { type: ClientMsgType.FastPhrase; payload: FastPhrasePayload }
  | { type: ClientMsgType.Surrender; payload?: SurrenderPayload }
  | { type: ClientMsgType.PieceLock; payload: PieceLockPayload }
  | { type: ClientMsgType.Ping; payload?: PingPayload }
  | { type: ClientMsgType.ConnTest; payload: ConnTestPayload }
  | { type: ClientMsgType.ForceStart; payload?: Record<string, never> }
  | { type: ClientMsgType.SpectateRoom; payload: SpectateRoomPayload }
  | { type: ClientMsgType.QueueJoin; payload?: QueueJoinPayload }
  | { type: ClientMsgType.QueueLeave; payload?: Record<string, never> }
  | { type: ClientMsgType.QueueConfirm; payload?: Record<string, never> }
  | { type: ClientMsgType.QueueDecline; payload?: Record<string, never> };

// ===== Server → Client =====

export enum ServerMsgType {
  RoomCreated = 'room_created',
  RoomSnapshot = 'room_snapshot', // full authoritative room state; sent on join and after roster/phase changes
  PlayerJoined = 'player_joined',
  PlayerLeft = 'player_left',
  ChatMessage = 'chat_message',
  FastPhrase = 'fast_phrase', // one-tap sportsmanship during a match (GDD room.fast_phrase) — ephemeral, not chat history
  GameStart = 'game_start', // per-recipient: the shared seed + this player's index
  PieceLockedRelay = 'piece_locked', // one player's lock forwarded to the opponents (shadow boards)
  GarbageApplied = 'garbage_applied', // rows a player just absorbed — keeps the shadow boards honest
  GarbageArrive = 'garbage_arrive', // server-scheduled attack rows against this player
  OpponentDropped = 'opponent_dropped', // a seat lost its socket mid-match; the seat is held for a rejoin
  /** Block E (shortlist/bo4): a player is out of the running match; the rest keep playing. */
  PlayerEliminated = 'player_eliminated',
  /** Block E3 (bo4): a round of the series ended — who won it and the running series score. */
  RoundOver = 'round_over',
  /** Block E3 (bo4): a break between rounds — when the next one starts (series continues). */
  BreakStart = 'break_start',
  ResyncRequest = 'resync_request', // your step counter is ahead: retransmit the missing piece_locks
  MatchOver = 'match_over',
  /** Block E4: one-shot state for a spectator that just joined — room, live boards, match clock. */
  SpectatorWelcome = 'spectator_welcome',
  /** Block F (05_RATING §4): the matchmaking queue state of the client (queued/found + wait). */
  QueueStatus = 'queue_status',
  /** Block F (05_RATING §4.2): the match formed — pre-match popup with a confirm countdown. */
  MatchFound = 'match_found',
  /** Block AFK (07_AFK_DETECTION): a targeted warning to an idle seat — one more timeout and it is out. */
  AfkWarning = 'afk_warning',
  Pong = 'pong',
  ConnTestAck = 'conn_test_ack', // one ack per probe frame, with the server's counters for this socket
  Error = 'error',
}

export type RoomPhase = 'lobby' | 'playing' | 'over';

export interface RoomPlayerRef {
  id: string;
  name: string;
  host: boolean;
  ready: boolean;
  connected: boolean;
  /** Seat assigned at join (0-based); stable for the life of the room. */
  playerIndex: number;
  /** Block E: the seat's persistent anonymous profile id (absent for legacy clients). */
  profileId?: string;
  /** Block E (shortlist/bo4): the seat is out of the running match. */
  eliminated?: boolean;
}

export interface RoomSnapshot {
  code: string;
  phase: RoomPhase;
  maxPlayers: number;
  players: RoomPlayerRef[];
  /** Last ~20 room-chat messages, oldest first (a late joiner sees context). */
  chat: ChatMessagePayload[];
  /** Block E: the room's display name (host-set or `Комната <code>`). */
  name: string;
  /** Block E: league the room plays under. */
  league: LeagueType;
  /** Block E: attack targeting (heads-up is always `top`). */
  targeting: TargetingMode;
  /** Block E: true when the room was created with a password (the password itself never travels). */
  locked: boolean;
  /**
   * Block E (GDD §3.3): the room has been full for the ready-check timeout and nobody is ready —
   * the host may now start anyway (`force_start`).
   */
  canForceStart: boolean;
  /**
   * Block E3 (bo4): the running series state, so a rejoining client can rebuild the scoreboard.
   * Absent for single-round leagues and before the first round.
   */
  series?: RoomSeriesState;
  /** Block E4: how many spectators are watching this room right now (capped per room). */
  spectators?: number;
}

/** Block E3 (bo4): the series scoreboard carried on the room snapshot. */
export interface RoomSeriesState {
  /** The round in progress (or the last one played); 1-based. */
  round: number;
  /** Rounds won per playerId. */
  wins: Record<string, number>;
  /** Certified lines summed across rounds, per playerId. */
  lines: Record<string, number>;
  /** Round wins needed to take the series (backend `bo4WinsNeeded`). */
  winsNeeded: number;
  /** Maximum rounds the series can last (backend `bo4MaxRounds`). */
  maxRounds: number;
}

/** Block E4: one player's current board, so a joining spectator sees the live stack (not an empty one). */
export interface SpectatorBoardState {
  playerId: string;
  /** Cell colour values, row-major (`0` = empty); the same shape the shadow boards render. */
  board: number[][];
  linesCleared: number;
  eliminated: boolean;
}

/** The live clock of the running match, minus the seed — a spectator renders from board state. */
export interface SpectatorMatchInfo {
  startTime: number;
  timeLimitSec: number;
  league: LeagueType;
  /** bo4 only: which round of the series is running. */
  round?: number;
}

/**
 * Block E4 (04_SPECTATOR_MODE.md): everything a spectator needs the moment it joins — the room
 * snapshot (roster, phase, chat history), the running match clock (if any), every player's current
 * board, and the bo4 series score. After this the server streams the same relay events players get.
 */
export interface SpectatorWelcomePayload {
  room: RoomSnapshot;
  /** Null while the room sits in the lobby or after the match is over. */
  match: SpectatorMatchInfo | null;
  boards: SpectatorBoardState[];
  series?: RoomSeriesState | null;
}

// ===== Block F: matchmaking (05_RATING_ELO_SYSTEM.md §4) =====

/**
 * Block F (§4): the state of the client's own queue slot. `waitedSec` is the server-clock wait
 * since `queue_join` — the lobby shows «ищем… Ns» from it; an exact `estimated_wait` is not
 * computed in v1 (owner decision).
 */
export interface QueueStatusPayload {
  state: 'queued' | 'found';
  waitedSec: number;
}

/** One player card of the pre-match popup (§4.2): display name + the current MMR. */
export interface MatchFoundPlayer {
  name: string;
  mmr: number;
}

/**
 * Block F (§4.2): the match formed. Every participant gets this card and `confirmSec` seconds to
 * confirm: all confirm → the server seats everyone into a room (auto-ready, the match starts);
 * one declines or times out → the rest return to the queue with their `joined_at` kept.
 */
export interface MatchFoundPayload {
  matchId: string;
  league: LeagueType;
  /** Seat order: the first listed is the first seated (host, its targeting becomes the room's). */
  players: MatchFoundPlayer[];
  confirmSec: number;
}

/** One row of the public lobby list (GET /api/mp/rooms). No passwords, no player ids. */
export interface RoomListItem {
  code: string;
  name: string;
  league: LeagueType;
  targeting: TargetingMode;
  locked: boolean;
  players: number;
  maxPlayers: number;
  phase: RoomPhase;
  hostName: string;
  /** Block E4: current spectator count (shown as «👁 N» on the lobby card). */
  spectators?: number;
}

export interface RoomCreatedPayload {
  room: RoomSnapshot;
  /** Rejoin token, issued to this socket only (never broadcast). */
  token: string;
  /** The joiner's own player id — the client cannot derive it from the snapshot. */
  playerId: string;
}

export interface RoomSnapshotPayload {
  room: RoomSnapshot;
}

export interface PlayerJoinedPayload {
  player: RoomPlayerRef;
}

export type PlayerLeftReason = 'left' | 'disconnect_timeout';

export interface PlayerLeftPayload {
  playerId: string;
  name: string;
  reason: PlayerLeftReason;
}

export interface ChatMessagePayload {
  playerId: string;
  name: string;
  text: string;
  ts: number;
}

/**
 * Client side: one preset sportsmanship phrase during a match (GDD room.fast_phrase). The
 * presets are a client UX concern; the server sanitizes, rate-limits (one per player per
 * fastPhraseRateLimitMs) and broadcasts — phrases never enter chat history.
 */
export interface FastPhrasePayload {
  text: string;
}

/** Server side: who said it, stamped by the server clock. */
export interface FastPhraseReceived {
  playerId: string;
  name: string;
  text: string;
  ts: number;
}

export interface GameStartPayload {
  /** uint32, GDD §2.2 — every seat runs the same seeded 7-bag from this number. */
  seed: number;
  /** Wall-clock ms when the round must start; clients align their tick clocks to it. */
  startTime: number;
  playerIndex: number; // recipient-specific
  /** Block E: the league this match runs under. */
  league: LeagueType;
  /**
   * Block E: the match clock in seconds for this league (heads-up 180, shortlist 300, bo4 round 90).
   * The client shows a countdown and the server is the one that ends the match on it.
   */
  timeLimitSec: number;
  /** Block E3 (bo4): which round of the series this is (1-based). Absent for single-round leagues. */
  round?: number;
}

export type MatchOverReason = 'surrender' | 'forfeit' | 'survival' | 'points' | 'topout' | 'last_standing';

/** Why a seat left a multi-player (shortlist/bo4) match while the rest kept playing.
 *  Block AFK (design.game/07_AFK_DETECTION.md): 'afk' — the seat stayed connected but went idle
 *  past the AFK timeout (warned first, eliminated on the second timeout). */
export type EliminationReason = 'topout' | 'surrender' | 'reload' | 'left' | 'disconnect' | 'invalid_move' | 'afk';

export interface PlayerEliminatedPayload {
  playerId: string;
  name: string;
  reason: EliminationReason;
  /** Survivors still in the match (shortlist/bo4); empty once the match is decided. */
  survivors: string[];
}

/** Block AFK (07_AFK_DETECTION): targeted warning to an idle seat — the elimination timeout is
 *  `secondsLeft` away; another timeout without a piece_lock eliminates the seat (reason 'afk'). */
export interface AfkWarningPayload {
  playerId: string;
  secondsLeft: number;
}

/** How a bo4 round ended: the last seat standing, or the clock ran out (top scorer won). */
export type RoundOverReason = 'last_standing' | 'survival';

/**
 * Block E3 (bo4): one round of the series is over. `winnerId` is the seat that took the round
 * (null on a dead heat at the time limit); `wins`/`lines` are the running series totals after
 * this round, keyed by playerId — the client keeps its scoreboard honest between rounds.
 */
export interface RoundOverPayload {
  round: number;
  winnerId: string | null;
  reason: RoundOverReason;
  wins: Record<string, number>;
  lines: Record<string, number>;
}

/**
 * Block E3 (bo4): the series is not decided yet — a short break precedes the next round.
 * `nextRoundAt` is the wall-clock ms when the next `game_start` arrives.
 */
export interface BreakStartPayload {
  /** The round that just ended. */
  round: number;
  /** The round that is coming. */
  nextRound: number;
  nextRoundAt: number;
  wins: Record<string, number>;
  lines: Record<string, number>;
}

/**
 * What actually happened behind the rule verdict. `reason` says how the rules scored it (who
 * wins); `detail` says what one of the humans did — the result screen needs it to tell the
 * winner "your opponent reloaded the page" instead of the shrug "surrendered or left", and to
 * say which seat the server's replay threw out.
 */
export type MatchOverDetail =
  | 'surrender_button' // someone pressed «Сдаться»
  | 'reload' // a seat lost its board to a page reload (an honest technical forfeit)
  | 'left_room' // a seat pressed «Выход» / left the room while the match was running
  | 'disconnect' // a seat dropped the socket and did not return within the grace
  | 'invalid_move' // the server's replay rejected a seat's move (anticheat)
  | 'topout' // a stack reached the top and killed its owner
  | 'time_limit'; // the match clock ran out

// One player's lock, relayed to the opponents so they can draw a shadow board: the receiver
// replays the placement (pieceType+rotation at x/y, then line clears) on a local BoardManager.
export interface PlayerPieceLockPayload {
  playerId: string;
  lock: PieceLockPayload;
}

// Garbage the server scheduled against a player. `arrivals` is a batch so a mid-match rejoin
// gets the full pending queue in one message (applyAt in the past = apply immediately).
export interface GarbageArrival {
  rows: number[][]; // bottom-to-top, 0 = hole, 1..7 = colored garbage cells
  applyAt: number; // server-clock ms; the client inserts when its synced clock reaches it
}
export interface GarbageArrivePayload {
  arrivals: GarbageArrival[];
}

/**
 * Garbage a player has just absorbed, relayed to the opponents so their shadow boards show the
 * same stack the real board has. `groups` are the arrival row-sets in the order the player
 * inserted them (each group bottom-to-top, same encoding as `GarbageArrival.rows`). The relay
 * goes out *before* the `piece_locked` of the same report: rows first, then the piece placement.
 */
export interface GarbageAppliedPayload {
  playerId: string;
  groups: number[][][];
}

/**
 * A seat lost its socket while a match was running. Sent immediately (not only when the rejoin
 * grace expires) so the players still in the match know why the opponent stopped moving, and
 * until when a return still counts as a return. `returnBy` is a server-clock deadline.
 */
export interface OpponentDroppedPayload {
  playerId: string;
  name: string;
  returnBy: number | null;
}

/**
 * The server's replay of your board is missing one or more of your own `piece_lock` reports
 * (your step counter ran ahead of what it received — usually a report lost in transit, not a
 * cheat). Retransmit every lock with `globalStep` in `[expectedStep, gotStep)` in order; the
 * server keeps the match running until `deadline` (server clock) and only then calls it a
 * forfeit. Clients that do not implement this simply keep the old behaviour.
 */
export interface ResyncRequestPayload {
  expectedStep: number;
  gotStep: number;
  deadline: number;
}

/**
 * Block E5: the per-seat rating delta attached to a MatchResult for seats that carry a profileId.
 * Absent for unrated seats (no profile) and for spectators. `tier` is the post-match snapshot.
 */
export interface PlayerMatchRating {
  mmrDelta: number;
  newMmr: number;
  tier: TierId;
  expGained: number;
  newLevel: number;
  levelUp: boolean;
}

export interface MatchResult {
  playerId: string;
  name: string;
  /** Winner first, then by placement. */
  placement: number;
  /** Engine counters reported at `piece_lock` time until block D certifies them. */
  score: number;
  lines: number;
  /** Block E3 (bo4): rounds won across the series. Absent for single-round leagues. */
  wins?: number;
  /** Block E5: rating/EXP delta. Absent when the seat has no profile or rating is disabled. */
  rating?: PlayerMatchRating;
}

export interface MatchOverPayload {
  reason: MatchOverReason;
  /** Optional so an older server still parses on a newer client (and vice versa). */
  detail?: MatchOverDetail;
  winnerId: string | null;
  results: MatchResult[];
}

export interface PongPayload {
  clientTs?: number;
  serverTs: number;
}

export enum MpErrorCode {
  BadRequest = 'bad_request',
  BadName = 'bad_name',
  RoomNotFound = 'room_not_found',
  BadToken = 'bad_token',
  RoomFull = 'room_full',
  /** Block E: the room has a password and the join carried none or the wrong one. */
  RoomLocked = 'room_locked',
  BadPhase = 'bad_phase',
  NotInRoom = 'not_in_room',
  BadMessage = 'bad_message', // unknown type / malformed payload
  RateLimited = 'rate_limited',
  InvalidMove = 'invalid_move', // piece_lock failed the server replay (anticheat: mismatch → drop)
}

export interface MpErrorPayload {
  code: MpErrorCode;
  message: string;
  /**
   * Structured detail when the server refused a `piece_lock` report it could not parse: which
   * field failed the shape check, what value it carried and which step the report claimed.
   * Without this the match log said only "Malformed piece_lock payload" and the next question —
   * "which field, exactly?" — was unanswerable (that is how PRA4 was lost without an explanation).
   */
  field?: string;
  value?: string;
  step?: number;
  /** What the value was expected to be — e.g. the legal origin range for that piece and rotation. */
  hint?: string;
}

export type ServerMessage =
  | { type: ServerMsgType.RoomCreated; payload: RoomCreatedPayload }
  | { type: ServerMsgType.RoomSnapshot; payload: RoomSnapshotPayload }
  | { type: ServerMsgType.PlayerJoined; payload: PlayerJoinedPayload }
  | { type: ServerMsgType.PlayerLeft; payload: PlayerLeftPayload }
  | { type: ServerMsgType.ChatMessage; payload: ChatMessagePayload }
  | { type: ServerMsgType.FastPhrase; payload: FastPhraseReceived }
  | { type: ServerMsgType.GameStart; payload: GameStartPayload }
  | { type: ServerMsgType.PieceLockedRelay; payload: PlayerPieceLockPayload }
  | { type: ServerMsgType.GarbageArrive; payload: GarbageArrivePayload }
  | { type: ServerMsgType.GarbageApplied; payload: GarbageAppliedPayload }
  | { type: ServerMsgType.OpponentDropped; payload: OpponentDroppedPayload }
  | { type: ServerMsgType.PlayerEliminated; payload: PlayerEliminatedPayload }
  | { type: ServerMsgType.AfkWarning; payload: AfkWarningPayload }
  | { type: ServerMsgType.RoundOver; payload: RoundOverPayload }
  | { type: ServerMsgType.BreakStart; payload: BreakStartPayload }
  | { type: ServerMsgType.ResyncRequest; payload: ResyncRequestPayload }
  | { type: ServerMsgType.MatchOver; payload: MatchOverPayload }
  | { type: ServerMsgType.SpectatorWelcome; payload: SpectatorWelcomePayload }
  | { type: ServerMsgType.QueueStatus; payload: QueueStatusPayload }
  | { type: ServerMsgType.MatchFound; payload: MatchFoundPayload }
  | { type: ServerMsgType.Pong; payload: PongPayload }
  | { type: ServerMsgType.ConnTestAck; payload: ConnTestAckPayload }
  | { type: ServerMsgType.Error; payload: MpErrorPayload };

/** Interval an MP client should send app-level `ping` at (server answers `pong`). */
export const MP_CLIENT_PING_MS = 25_000;
/** Server transport heartbeat: ws-level ping every 30 s (README pattern of `ws`). */
export const MP_WS_TRANSPORT_PING_MS = 30_000;

/** Normalizes a wire room code: trims, uppercases, strips separators (`ab-12` → `AB12`). */
export function normalizeRoomCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/[\s\-_]/g, '');
}
