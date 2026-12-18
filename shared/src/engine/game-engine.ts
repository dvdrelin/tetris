import {
  GameState, Position, RotationState, GameMode, GameOverReason,
  Cell, Piece, PieceType
} from '../domain/types';
import { BoardManager } from '../domain/board';
import { PieceFactoryProvider, PIECE_SHAPES, buildPiece } from '../domain/pieces';
import { planGemWave, gemWaveScore, cellKey } from '../domain/gem-match';
import {
  AnyCommand, CommandType, MoveCommand, StartGameCommand, InsertGarbageCommand
} from '../cqrs/commands';
import { AnyQuery, QueryType } from '../cqrs/queries';
import { GAME_CONFIG, LOCK_CONFIG, QUEUE_SIZE, SCORING_CONFIG, dropInterval } from '../config/game-config';

// One successful placement = one protocol step (GDD §2.2/2.3): `globalStep` numbers placements
// for the session, and the payload is exactly what a client reports in `piece_lock` and the
// server's replay compares against. Positions/rotation are the lock-time values (before the
// next spawn), counters are post-lock so score/lines/combo match the client's view.
/**
 * Как фигура добралась до того места, где встала: спавн, число успешных сдвигов и повороты с
 * индексами применённого SRS-кика (0 = поворот без смещения). Это диагностика разбора матча, а не
 * правила: сервер пишет след в лог и ничего по нему не проверяет.
 */
export interface PieceTrace {
  spawn: { x: number; y: number };
  moves: number;
  rotations: { from: number; to: number; kick: number }[];
  /** Сколько поворотов не влезло в обрезанный список (обычно 0). */
  more?: number;
}

export interface PieceLockInfo {
  globalStep: number;
  pieceType: PieceType;
  x: number;
  y: number;
  rotation: number;
  linesCleared: number;
  score: number;
  level: number;
  totalLines: number;
  combo: number;
  trace?: PieceTrace;
  /** Что лежало в hold-слоте в момент лока (null = слот пуст). Для сверки с зеркалом сервера. */
  heldType?: PieceType | null;
}

// Result of an applied InsertGarbage command (also the server's `attack_apply` evidence).
export interface GarbageInfo {
  rows: number;       // garbage rows that landed
  pushedOut: number;  // board rows that left the top; >0 counted only if they held locked cells
}

// One resolved Gem Match cascade (design.game/09 §4, POC): how many matches exploded, how many
// cascade waves it took and the score they paid. The UI consumes it for particles/banners; the
// protocol is not touched — gem-match is single-player POC, MP replay stays vanilla.
export interface GemMatchInfo {
  matches: number;
  waves: number;
  score: number;
  // Board rows (pre-explosion coords) that exploded, so the UI can flash/burst them.
  rows: number[];
}

export interface GameEngineCallbacks {
  onStateChange?: () => void;
  onLineClear?: (count: number, combo: number) => void;
  onGameOver?: (score: number) => void;
  onPieceLocked?: (lock: PieceLockInfo) => void;
  onGarbageInserted?: (info: GarbageInfo) => void;
  onGemMatch?: (info: GemMatchInfo) => void;
}

// ===== SRS wall-kick tables =====
// Rotation indices: 0 = spawn, 1 = R (CW from spawn), 2 = 180, 3 = L (CCW from spawn).
// Offsets are in ENGINE coordinates: +x right, +y DOWN. The classic SRS tables use
// +y up, so their y signs are inverted here. Tables are direction-specific: the CW and
// CCW kick lists are different, and I-piece kicks differ from JLSTZ kicks.
interface Kick { x: number; y: number }

const KICKS_JLSTZ: Record<string, Kick[]> = {
  '0>1': [{ x: 0, y: 0 }, { x: -1, y: 0 }, { x: -1, y: -1 }, { x: 0, y: 2 }, { x: -1, y: 2 }],
  '1>0': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: -2 }, { x: 1, y: -2 }],
  '1>2': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: -2 }, { x: 1, y: -2 }],
  '2>1': [{ x: 0, y: 0 }, { x: -1, y: 0 }, { x: -1, y: -1 }, { x: 0, y: 2 }, { x: -1, y: 2 }],
  '2>3': [{ x: 0, y: 0 }, { x: -1, y: 0 }, { x: -1, y: -1 }, { x: 0, y: 2 }, { x: -1, y: 2 }],
  '3>2': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: -2 }, { x: 1, y: -2 }],
  '3>0': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: -1 }, { x: 0, y: 2 }, { x: 1, y: 2 }],
  '0>3': [{ x: 0, y: 0 }, { x: -1, y: 0 }, { x: -1, y: 1 }, { x: 0, y: -2 }, { x: -1, y: -2 }],
  // 180° turns (A5) have their own kick set: a half turn is one rotation with one kick attempt,
  // not two 90° rotations. Classic y-up offsets (0,0) (±1,0) (0,±1), y inverted for engine coords.
  '0>2': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: -1 }, { x: 0, y: 1 }],
  '2>0': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: -1 }, { x: 0, y: 1 }],
  '1>3': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: -1 }, { x: 0, y: 1 }],
  '3>1': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: -1 }, { x: 0, y: 1 }],
};

const KICKS_I: Record<string, Kick[]> = {
  '0>1': [{ x: 0, y: 0 }, { x: -2, y: 0 }, { x: 1, y: 0 }, { x: -2, y: 1 }, { x: 1, y: -2 }],
  '1>0': [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: -1, y: 0 }, { x: 2, y: -1 }, { x: -1, y: 2 }],
  '1>2': [{ x: 0, y: 0 }, { x: -1, y: 0 }, { x: 2, y: 0 }, { x: -1, y: -2 }, { x: 2, y: 1 }],
  '2>1': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: -2, y: 0 }, { x: 1, y: 2 }, { x: -2, y: -1 }],
  '2>3': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: -2, y: 0 }, { x: 1, y: 2 }, { x: -2, y: -1 }],
  '3>2': [{ x: 0, y: 0 }, { x: -1, y: 0 }, { x: 2, y: 0 }, { x: -1, y: -2 }, { x: 2, y: 1 }],
  '3>0': [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: -1, y: 0 }, { x: 2, y: -1 }, { x: -1, y: 2 }],
  '0>3': [{ x: 0, y: 0 }, { x: -2, y: 0 }, { x: 1, y: 0 }, { x: -2, y: 1 }, { x: 1, y: -2 }],
  // I-piece 180° kicks (A5): the same half-turn offsets as JLSTZ.
  '0>2': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: -1 }, { x: 0, y: 1 }],
  '2>0': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: -1 }, { x: 0, y: 1 }],
  '1>3': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: -1 }, { x: 0, y: 1 }],
  '3>1': [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: -1 }, { x: 0, y: 1 }],
};

const KICKS_O: Record<string, Kick[]> = {
  '0>1': [{ x: 0, y: 0 }], '1>0': [{ x: 0, y: 0 }],
  '1>2': [{ x: 0, y: 0 }], '2>1': [{ x: 0, y: 0 }],
  '2>3': [{ x: 0, y: 0 }], '3>2': [{ x: 0, y: 0 }],
  '3>0': [{ x: 0, y: 0 }], '0>3': [{ x: 0, y: 0 }],
  // O is symmetric: a half turn needs no offset at all.
  '0>2': [{ x: 0, y: 0 }], '2>0': [{ x: 0, y: 0 }],
  '1>3': [{ x: 0, y: 0 }], '3>1': [{ x: 0, y: 0 }],
};

function kicksFor(type: PieceType, from: number, to: number): Kick[] {
  const key = `${from}>${to}`;
  const table = type === PieceType.I ? KICKS_I : type === PieceType.O ? KICKS_O : KICKS_JLSTZ;
  return table[key] ?? [{ x: 0, y: 0 }];
}

// A single frame delta is capped so that a background tab (rAF paused for seconds) cannot
// teleport a piece to the bottom in one tick. 250ms is well above a real frame (~16ms) and
// well below a tab-switch gap.
const MAX_TICK_DELTA_MS = 250;

export class GameEngine {
  private boardManager: BoardManager;
  private pieceFactory: PieceFactoryProvider;
  private callbacks: GameEngineCallbacks;

  // Mutable state (not exposed directly)
  private board: Cell[][] = [];
  private readonly width: number;
  private readonly height: number;
  private currentPiece: Piece | null = null;
  private currentPos: Position = { x: 0, y: 0 };
  private currentRotation: RotationState = { index: 0 };
  // Upcoming pieces, nearest first (A6). There is no separate "next piece" field: nextQueue[0]
  // is the next piece, and the queue is always kept at QUEUE_SIZE entries.
  private nextQueue: PieceType[] = [];
  private holdType: PieceType | null = null;
  private canHold: boolean = true;
  private score: number = 0;
  private level: number = 1;
  private linesCleared: number = 0;
  private combo: number = 0;
  private _isRunning: boolean = false;
  private _isPaused: boolean = false;
  private _isGameOver: boolean = false;
  // Why the game ended (null until it does). Hardcore deaths are invisible in Arcade, so the
  // cause is part of the state and reaches the overlay verbatim.
  private _overReason: GameOverReason | null = null;
  private mode: GameMode;
  // Gravity timing lives here, not in the UI: Tick carries elapsed milliseconds and the
  // engine decides how many rows the piece falls.
  private gravityAccumulator: number = 0;
  private elapsedMs: number = 0;
  // Lock delay (A3): counted from Tick milliseconds only, never from a wall clock, so paused
  // time and background tabs can never spend the lock timer.
  private lockAccumulator: number = 0;
  private lockResets: number = 0;
  // Placement counter for the multiplayer protocol (GDD global_step): incremented on every
  // successful placement, 1-based at emit time.
  private globalStep: number = 0;
  /** След текущей фигуры для диагностики матчей (см. PieceTrace): спавн, сдвиги, повороты с киками. */
  private traceSpawn: { x: number; y: number } = { x: 0, y: 0 };
  private traceMoves = 0;
  private traceRotations: { from: number; to: number; kick: number }[] = [];
  // Total garbage rows this engine has absorbed since the match started. The reporting client
  // rides this number on every `piece_lock` so the server replay applies exactly the rows the
  // real board has — scheduled-but-not-yet-inserted garbage must not appear on the replay board.
  private garbageRowsApplied: number = 0;
  // Gem Match POC (design.game/09 §4): opt-in bonus rule, off by default (see constructor).
  private readonly gemMatchEnabled: boolean;

  constructor(
    callbacks: GameEngineCallbacks,
    options?: { seed?: number; pieceFactory?: PieceFactoryProvider; gemMatch?: boolean },
  ) {
    this.callbacks = callbacks;
    const config = GAME_CONFIG;
    this.width = config.boardWidth;
    this.height = config.boardHeight;
    this.boardManager = new BoardManager(config.boardWidth, config.boardHeight);
    // MP block A: `{ seed }` makes the whole engine deterministic (mulberry32-driven 7-bag) —
    // the server replays a session on the same seed and the same command stream. Without a
    // seed, behavior is unchanged: Math.random for single-player.
    this.pieceFactory =
      options?.pieceFactory ??
      new PieceFactoryProvider(options?.seed !== undefined ? { seed: options.seed } : undefined);
    this.mode = GameMode.Arcade;
    // Gem Match POC (design.game/09 §4): opt-in rule. Default false keeps every existing
    // consumer (MP client engine, server replay in matchState) byte-identical: the rule is a
    // proposal until its numbers land in 02_GAME_CONFIG.json.
    this.gemMatchEnabled = options?.gemMatch === true;

    // Fill the visible queue (A6)
    this.nextQueue = this.fillQueue();
  }

  private fillQueue(): PieceType[] {
    const queue: PieceType[] = [];
    while (queue.length < QUEUE_SIZE) {
      queue.push(this.pieceFactory.nextPieceType());
    }
    return queue;
  }

  // ====== CQRS Command Handlers ======

  handleCommand(command: AnyCommand): void {
    // Once the game is over (or before it starts) only StartGame may reach the engine.
    if (command.type !== CommandType.StartGame && (this._isGameOver || !this._isRunning)) return;

    // One switch instead of a string-keyed handler map: TypeScript narrows `command`
    // to its concrete command type in every branch, so handlers get real parameter types.
    switch (command.type) {
      case CommandType.StartGame:
        this.startGame(command);
        return;
      case CommandType.MovePiece:
        this.movePiece(command);
        return;
      case CommandType.RotatePiece: {
        // A malformed direction is ignored instead of silently turning counter-clockwise.
        const direction = command.payload?.direction;
        if (direction !== 'cw' && direction !== 'ccw' && direction !== '180') return;
        const turn = direction === 'cw' ? 1 : direction === 'ccw' ? -1 : 2;
        this.rotatePiece(this.currentRotation.index, turn);
        return;
      }
      case CommandType.SoftDrop:
        this.softDrop();
        return;
      case CommandType.HardDrop:
        this.hardDrop();
        return;
      case CommandType.HoldPiece:
        this.holdPiece();
        return;
      case CommandType.Tick: {
        const dt = command.payload?.dt;
        this.tick(typeof dt === 'number' ? dt : 0);
        return;
      }
      case CommandType.PauseGame:
        this.pauseGame();
        return;
      case CommandType.ResumeGame:
        this.resumeGame();
        return;
      case CommandType.InsertGarbage:
        this.insertGarbage(command);
        return;
      default:
        // Unknown command type: ignore it.
        return;
    }
  }

  // ====== CQRS Query Handlers ======

  handleQuery(query: AnyQuery): unknown {
    switch (query.type) {
      case QueryType.GetGameState:
        return this.getGameState();
      case QueryType.GetNextPiece:
        return this.getNextPieceType();
      case QueryType.GetBoardState:
        return this.getBoardSnapshot();
      case QueryType.GetGhost:
        return this.getGhostY();
      default:
        return null;
    }
  }

  // ====== Game Lifecycle ======

  private startGame(command: StartGameCommand): void {
    // The store sends payload.mode (GameMode); `payload.hardcore` is kept as a legacy alias.
    const payload = command.payload as { mode?: number; hardcore?: boolean } | undefined;
    const requested = payload?.mode ?? (payload?.hardcore ? GameMode.Hardcore : GameMode.Arcade);
    this.mode = requested === GameMode.Hardcore ? GameMode.Hardcore : GameMode.Arcade;
    this.reset();
    this._isRunning = true;
    this._isPaused = false;
    this._isGameOver = false;
    this.spawnNextPiece();
    this.callbacks.onStateChange?.();
  }

  private pauseGame(): void {
    this._isPaused = true;
    this.callbacks.onStateChange?.();
  }

  private resumeGame(): void {
    this._isPaused = false;
    this.callbacks.onStateChange?.();
  }

  /**
   * C5: leave the play without finishing it. The engine stops running, but deliberately does NOT
   * fire onGameOver — an abandoned game has no right to enter the leaderboard or to spend the
   * score POST. Only a real game over (blocked spawn, hardcore death) reports the score.
   */
  stop(): void {
    if (!this._isRunning) return;
    this._isRunning = false;
    this._isPaused = false;
    this.callbacks.onStateChange?.();
  }

  reset(): void {
    this.boardManager.reset();
    this.board = this.boardManager.getCells();
    this.currentPiece = null;
    this.currentPos = { x: 0, y: 0 };
    this.currentRotation = { index: 0 };
    this.score = 0;
    this.level = 1;
    this.linesCleared = 0;
    this.combo = 0;
    this._isGameOver = false;
    this._overReason = null;
    this.gravityAccumulator = 0;
    this.elapsedMs = 0;
    this.lockAccumulator = 0;
    this.lockResets = 0;
    this.globalStep = 0;
    this.garbageRowsApplied = 0;
    this.holdType = null;
    this.canHold = true;
    // The queue is topped up, never re-dealt. Re-dealing would drop QUEUE_SIZE pieces the bag had
    // already dealt: the engine's first hand would become pull #(QUEUE_SIZE + 1) while a server
    // replay of the same seed (MP block D) still expects pull #1 — every real match then died on
    // the first lock with `invalid_move`. A seed's bag is dealt exactly once, in order, over the
    // whole life of this engine.
    while (this.nextQueue.length < QUEUE_SIZE) {
      this.nextQueue.push(this.pieceFactory.nextPieceType());
    }
  }

  // ====== Movement ======

  private movePiece(command: MoveCommand): void {
    if (!this.currentPiece || !this._isRunning || this._isPaused) return;
    const direction = command.payload?.direction;
    if (!direction) return;

    let dx = 0, dy = 0;
    switch (direction) {
      case 'left': dx = -1; break;
      case 'right': dx = 1; break;
      case 'down':
        // Down is a soft drop: it locks on the floor instead of killing, even in Hardcore.
        this.softDrop();
        return;
      default:
        // Unknown movement direction: ignore the command rather than treating it as a move.
        // Rotation is not a movement alias any more — it arrives as RotatePiece.
        return;
    }

    if (this.isValidPosition(this.currentPiece, { x: this.currentPos.x + dx, y: this.currentPos.y + dy })) {
      this.currentPos.x += dx;
      this.currentPos.y += dy;
      this.traceMoves += 1;
      this.onSuccessfulManipulation();
    } else if (this.mode === GameMode.Hardcore && this.hitsPlacedBlock(this.currentPiece, this.currentPos, dx, dy)) {
      // Hardcore rule (A2), refined in A13: a sideways move into a PLACED BLOCK is instant death —
      // into the side wall it is not. Holding `←`/`→` (DAS/ARR, B2) fires the same MovePiece over and
      // over and the engine cannot tell a fresh press from an auto-repeat, so the old rule made a held
      // key against the wall an unavoidable death. That is the "empty board, GAME OVER, no reason"
      // report and the prod records `dvdrelin` with score 0, no lines, level 1. Grinding against the
      // wall is now a harmless no-op in both modes; only the stack still kills, and it kills on every
      // attempt — so the rule is stateless again: a keyboard press, an auto-repeat and a future
      // networked multiplayer command are all judged identically.
      this.hardcoreDeath(GameOverReason.HardcoreWallCrash);
    }
    // Otherwise the move is refused: always in Arcade, and in Hardcore against the side wall.
    this.callbacks.onStateChange?.();
  }

  /**
   * True when a sideways move is stopped by a locked cell rather than by the board edge. Per occupied
   * cell: an out-of-bounds target is the wall (harmless), an in-bounds locked target is the stack
   * (lethal in Hardcore); a free target does not stop the move at all. A piece pressed both against a
   * wall and against a block still dies — the stack is what stopped it. Stateless by design: the same
   * command always yields the same verdict, which is what a networked session will need.
   */
  private hitsPlacedBlock(piece: Piece, pos: Position, dx: number, dy: number): boolean {
    for (let py = 0; py < piece.shape.length; py++) {
      for (let px = 0; px < piece.shape[py].length; px++) {
        if (piece.shape[py][px] === 0) continue;
        const targetX = pos.x + px + dx;
        const targetY = pos.y + py + dy;
        if (targetX < 0 || targetX >= this.width || targetY < 0 || targetY >= this.height) continue;
        if (this.boardManager.getCells()[targetY][targetX].locked) return true;
      }
    }
    return false;
  }

  private rotatePiece(rotationIndex: number, direction: number): void {
    if (!this.currentPiece || !this._isRunning || this._isPaused) return;

    const newRotation = ((rotationIndex + direction) % 4 + 4) % 4;
    const rotatedShape = PIECE_SHAPES[this.currentPiece.type][newRotation];

    // Direction-specific SRS wall kicks for this piece and this rotation pair.
    const kicks = kicksFor(this.currentPiece.type, rotationIndex, newRotation);

    const rotatedPiece = buildPiece(this.currentPiece.type, rotatedShape);

    for (const [kickIndex, kick] of kicks.entries()) {
      const testPos = { x: this.currentPos.x + kick.x, y: this.currentPos.y + kick.y };
      if (this.isValidPosition(rotatedPiece, testPos)) {
        this.currentRotation.index = newRotation;
        this.currentPos = testPos;
        // Индекс кика — то, что отличает «чистый» поворот от wall/floor-смещения: по нему видно,
        // легально ли фигура оказалась у стены (разбор 5QBH начался именно с этого вопроса).
        this.traceRotations.push({ from: rotationIndex, to: newRotation, kick: kickIndex });
        // Rebuild shape + matching colors for the active rotation.
        this.currentPiece = rotatedPiece;
        this.onSuccessfulManipulation();
        this.callbacks.onStateChange?.();
        return;
      }
    }

    // No valid position after all kicks → instant death in hardcore mode.
    if (this.mode === GameMode.Hardcore) {
      this.hardcoreDeath(GameOverReason.HardcoreRotationStuck);
    }
  }

  private hardcoreDeath(reason: GameOverReason): void {
    this._isGameOver = true;
    this._isRunning = false;
    this._overReason = reason;
    this.callbacks.onGameOver?.(this.score);
    this.callbacks.onStateChange?.();
  }

  private softDrop(): void {
    if (!this.currentPiece || !this._isRunning || this._isPaused) return;
    const nextPos = { x: this.currentPos.x, y: this.currentPos.y + 1 };
    if (this.isValidPosition(this.currentPiece, nextPos)) {
      this.currentPos = nextPos;
      this.score += SCORING_CONFIG.softDrop;
      // Soft drop onto the surface locks immediately: the lock timer is for gravity landings.
      if (this.isGrounded()) {
        this.placePiece();
        return;
      }
      this.lockAccumulator = 0;
      this.callbacks.onStateChange?.();
    } else {
      // Cannot move down: lock the piece where it actually is (never below the floor).
      this.placePiece();
    }
  }

  private hardDrop(): void {
    if (!this.currentPiece || !this._isRunning || this._isPaused) return;
    const dropDist = this.landingRow(this.currentPiece, this.currentPos) - this.currentPos.y;
    this.currentPos.y += dropDist;
    this.score += SCORING_CONFIG.hardDrop * dropDist;
    this.placePiece();
  }

  // ====== Game Tick ======

  // dtMs = milliseconds elapsed since the previous Tick. Gravity is accumulated here, so a
  // dropped frame loses no time: the leftover is carried into the next tick, and a long frame
  // can pay for several rows. Auto-drop runs in both modes; Hardcore differs by death on a
  // blocked move, not by having no gravity.
  private tick(dtMs: number): void {
    if (!this.currentPiece || !this._isRunning || this._isPaused) return;

    // A missing, negative, NaN or Infinity delta contributes no time: gravity can never run
    // backwards and the accumulator can never become NaN.
    const dt = Number.isFinite(dtMs) ? Math.min(Math.max(dtMs, 0), MAX_TICK_DELTA_MS) : 0;
    this.elapsedMs += dt;

    // Gravity runs only while the piece can still fall. Once it rests on the floor or on locked
    // cells, the same dt feeds the lock timer instead (A3). A piece that lands mid-frame starts
    // its lock delay on the next Tick: the frame that carried it down is not lock time.
    if (this.isGrounded()) {
      this.lockAccumulator += dt;
      if (this.lockAccumulator >= LOCK_CONFIG.delayMs) {
        this.placePiece();
      }
    } else {
      let interval = dropInterval(this.level, this.mode);
      this.gravityAccumulator += dt;
      while (this.gravityAccumulator >= interval) {
        this.gravityAccumulator -= interval;
        const pieceBefore: Piece | null = this.currentPiece;
        this.autoDrop();
        // The piece locked (or the game ended): stop spending the remaining time on a new piece.
        if (this._isGameOver || this.currentPiece !== pieceBefore) {
          this.gravityAccumulator = 0;
          break;
        }
        // A line clear can raise the level, and the level changes the interval.
        interval = dropInterval(this.level, this.mode);
        if (this.isGrounded()) {
          // Landed by gravity: leftover gravity time is not carried over into the lock timer.
          this.gravityAccumulator = 0;
          break;
        }
      }
    }

    this.callbacks.onStateChange?.();
  }

  private autoDrop(): void {
    if (!this.currentPiece) return;
    if (this.isValidPosition(this.currentPiece, { x: this.currentPos.x, y: this.currentPos.y + 1 })) {
      this.currentPos.y += 1;
    }
    // A gravity landing does not lock the piece: tick() spends the next LOCK_CONFIG.delayMs of
    // active play on the lock timer, during which moves and rotations can still restart it.
  }

  // ====== Lock delay (A3) ======

  /** True when the piece cannot move down any more (floor or locked cells directly below). */
  isGrounded(): boolean {
    if (!this.currentPiece) return false;
    return !this.isValidPosition(this.currentPiece, { x: this.currentPos.x, y: this.currentPos.y + 1 });
  }

  /**
   * A successful move or rotation restarts the lock timer while the piece is grounded, at most
   * LOCK_CONFIG.maxResets times. After that budget is spent, the next successful manipulation
   * locks the piece where it stands.
   */
  private onSuccessfulManipulation(): void {
    if (!this.isGrounded()) {
      this.lockAccumulator = 0;
      return;
    }
    if (this.lockResets >= LOCK_CONFIG.maxResets) {
      this.placePiece();
      return;
    }
    this.lockResets++;
    this.lockAccumulator = 0;
  }

  // ====== Piece Placement ======

  private spawnNextPiece(): void {
    const type = this.nextQueue.shift() ?? this.pieceFactory.nextPieceType();
    while (this.nextQueue.length < QUEUE_SIZE) {
      this.nextQueue.push(this.pieceFactory.nextPieceType());
    }
    // A freshly spawned piece may be held once (A4).
    this.canHold = true;
    this.spawnPiece(type);
  }

  private spawnPiece(type: PieceType): void {
    const piece = this.pieceFactory.createPiece(type);
    this.currentPiece = piece;
    // Center the piece
    const offsetX = Math.floor((this.width - piece.shape[0].length) / 2);
    this.currentPos = { x: offsetX, y: 0 };
    this.currentRotation = { index: 0 };
    this.traceSpawn = { x: offsetX, y: 0 };
    this.traceMoves = 0;
    this.traceRotations = [];
    this.gravityAccumulator = 0;
    this.lockAccumulator = 0;
    this.lockResets = 0;

    // Check game over
    if (!this.isValidPosition(piece, this.currentPos)) {
      this._isGameOver = true;
      this._isRunning = false;
      // The same cause in both modes: the stack reached the spawn row. Arcade and Hardcore die
      // here identically — it is the only death an Arcade player sees.
      this._overReason = GameOverReason.BlockOut;
      this.callbacks.onGameOver?.(this.score);
      this.callbacks.onStateChange?.();
      return;
    }
    this.callbacks.onStateChange?.();
  }

  /**
   * Hold (A4): swap the active piece with the hold slot, once per piece. An empty slot pulls the
   * piece from the front of the queue; the queue is refilled to QUEUE_SIZE either way.
   */
  private holdPiece(): void {
    if (!this.currentPiece || !this._isRunning || this._isPaused) return;
    if (!this.canHold) return;

    const heldNow = this.currentPiece.type;
    const spawnType = this.holdType ?? this.nextQueue.shift() ?? this.pieceFactory.nextPieceType();
    this.holdType = heldNow;
    this.canHold = false;
    while (this.nextQueue.length < QUEUE_SIZE) {
      this.nextQueue.push(this.pieceFactory.nextPieceType());
    }
    // canHold stays false: the new piece of this turn cannot be held again.
    this.spawnPiece(spawnType);
  }

  /**
   * Incoming multiplayer garbage (MP block A): a validated InsertGarbage command. Malformed
   * payloads (empty, wrong row length, out-of-range colors, a fully filled row, more rows than
   * the board is tall) are ignored — the server's replay and the client's optimistic view run
   * the same rule, so a buggy or hostile host cannot desync them by a corrupt message.
   * The active piece rides up with the stack (GDD §1.1: garbage raises the whole field). The field
   * has no hidden rows, so a ride that would carry the piece past the top parks it at the spawn row
   * instead — and the game then ends only when the raised stack actually swallows that piece or when
   * locked rows are pushed off the top, never because a piece happened to sit near the top.
   */
  private insertGarbage(command: InsertGarbageCommand): void {
    const rows = command.payload?.rows;
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > this.height) return;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== this.width) return;
      let holes = 0;
      for (const v of row) {
        if (v === 0) { holes++; continue; }
        if (!Number.isInteger(v) || v < 1 || v > 7) return;
      }
      if (holes === 0) return;
    }

    const pushedOut = this.boardManager.insertGarbageRows(rows);
    this.garbageRowsApplied += rows.length;
    if (this.currentPiece) {
      // The active piece rides up with the stack. This engine has no hidden buffer rows (a piece
      // never enters y < 0), so a piece the push would carry past the top edge is parked at the
      // spawn row instead. Dying there then requires the stack itself to have swallowed the piece
      // — otherwise a single incoming row would kill anyone whose piece is still up high, which is
      // what "я умер после броска фигуры, стаканы ещё пустые" reports come from.
      const riddenY = this.currentPos.y - rows.length;
      this.currentPos = { x: this.currentPos.x, y: riddenY < 0 ? 0 : riddenY };
    }
    this.callbacks.onGarbageInserted?.({ rows: rows.length, pushedOut });

    const buried =
      this.currentPiece !== null && !this.isValidPosition(this.currentPiece, this.currentPos);
    const pushedOffBoard = pushedOut > 0 || buried;
    if (pushedOffBoard) {
      this._isGameOver = true;
      this._isRunning = false;
      this._overReason = GameOverReason.BlockOut;
      this.callbacks.onGameOver?.(this.score);
    }
    this.callbacks.onStateChange?.();
  }

  private placePiece(): void {
    if (!this.currentPiece) return;
    const placedPiece = this.currentPiece;
    const placedPos = { ...this.currentPos };
    const placedRotation = this.currentRotation.index;
    this.boardManager.setCells(placedPiece, placedPos);

    // Clear lines
    const linesCleared = this.boardManager.clearLines();
    if (linesCleared > 0) {
      this.combo++;
      this.linesCleared += linesCleared;
      const points = this.calculateScore(linesCleared, this.combo);
      this.score += points;

      // Level up
      const newLevel = Math.floor(this.linesCleared / 10) + 1;
      if (newLevel > this.level) {
        this.level = newLevel;
      }

      this.callbacks.onLineClear?.(linesCleared, this.combo);
    } else {
      // A gap without a line clear breaks the combo chain.
      this.combo = 0;
    }

    // Gem Match POC (design.game/09 §4.2): after every lock and after normal line clears, scan
    // the locked board for gem matches and explode their rows in cascade waves. The rule pays
    // score only: combo/linesCleared/level stay on the normal line-clear axis, and the
    // onPieceLocked payload below keeps its vanilla linesCleared (protocol unchanged).
    // Cross-piece (owner POC): a match made only of the piece just locked is not counted, so a
    // lone I/T/J/L no longer self-explodes; the bonus stays for alignments between pieces.
    if (this.gemMatchEnabled) {
      const selfCells = new Set<string>();
      for (let r = 0; r < placedPiece.shape.length; r++) {
        for (let c = 0; c < placedPiece.shape[r].length; c++) {
          if (placedPiece.shape[r][c]) {
            const bx = placedPos.x + c;
            const by = placedPos.y + r;
            if (by >= 0 && by < this.height && bx >= 0 && bx < this.width) {
              selfCells.add(cellKey(bx, by));
            }
          }
        }
      }
      this.resolveGemMatches(selfCells);
    }

    // MP block A: the lock is a protocol event. The client store (reporting `piece_lock`) and
    // the server replay subscribe to the same payload; globalStep numbers it for the session.
    this.globalStep++;
    const TRACED_ROTATIONS = 8
    this.callbacks.onPieceLocked?.({
      globalStep: this.globalStep,
      pieceType: placedPiece.type,
      x: placedPos.x,
      y: placedPos.y,
      rotation: placedRotation,
      linesCleared,
      score: this.score,
      level: this.level,
      totalLines: this.linesCleared,
      combo: this.combo,
      trace: {
        spawn: { ...this.traceSpawn },
        moves: this.traceMoves,
        rotations: this.traceRotations.slice(0, TRACED_ROTATIONS),
        ...(this.traceRotations.length > TRACED_ROTATIONS ? { more: this.traceRotations.length - TRACED_ROTATIONS } : {}),
      },
      heldType: this.holdType ?? null,
    });

    // Next piece: spawnNextPiece pulls from the queue and refills it.
    this.spawnNextPiece();

    this.callbacks.onStateChange?.();
  }

  private calculateScore(lines: number, combo: number): number {
    const config = SCORING_CONFIG;
    let points = 0;
    switch (lines) {
      case 1: points = config.single; break;
      case 2: points = config.double; break;
      case 3: points = config.triple; break;
      case 4: points = config.tetris; break;
    }
    return Math.floor(points * (1 + (combo - 1) * config.comboMultiplier));
  }

  /**
   * Gem Match cascade (design.game/09 §4.2): plan waves until no matches remain. Termination is
   * structural: every wave explodes at least one row holding a locked gem cell, so the locked-cell
   * count strictly decreases and no wave can repeat forever. Score per wave: +50 × matches ×
   * wave number (doc 09 §4.5 proposal). The board snapshot handed to the planner is the live one;
   * clearRows rebuilds it in place, exactly like clearLines does for full rows.
   */
  private resolveGemMatches(selfCells: Set<string>): void {
    let waves = 0;
    let totalMatches = 0;
    let totalScore = 0;
    const explodedRows: number[] = [];
    for (;;) {
      // The cross-piece filter applies to the first wave (the one the lock caused); cascade
      // waves re-scan the shifted board with the plain rule.
      const wave = planGemWave(
        this.boardManager.getCells(),
        undefined,
        waves === 0 ? selfCells : undefined,
      );
      if (wave === null) break;
      waves++;
      this.boardManager.clearRows(wave.rows);
      const points = gemWaveScore(wave, waves);
      totalMatches += wave.matches.length;
      totalScore += points;
      this.score += points;
      explodedRows.push(...wave.rows);
    }
    if (totalMatches > 0) {
      this.callbacks.onGemMatch?.({ matches: totalMatches, waves, score: totalScore, rows: explodedRows });
    }
  }

  // ====== Collision Detection ======

  isValidPosition(piece: Piece, pos: Position): boolean {
    return this.boardManager.isValidPosition(piece, pos);
  }

  /**
   * The row the piece would occupy if it fell straight down from `from` — the exact place it
   * locks on a hard drop. Uses the single collision rule (isValidPosition), so ghost and drop
   * can never disagree. `from.y` is trusted as a valid placement; a piece already resting
   * returns its own row.
   */
  private landingRow(piece: Piece, from: Position): number {
    let y = from.y;
    while (this.isValidPosition(piece, { x: from.x, y: y + 1 })) {
      y++;
    }
    return y;
  }

  /** Row where the current piece would lock — the only place the ghost position is computed. */
  getGhostY(): number {
    if (!this.currentPiece) return -1;
    return this.landingRow(this.currentPiece, this.currentPos);
  }

  /**
   * Garbage rows this engine has inserted since the match started — the number the MP client
   * reports on every `piece_lock` (`PieceLockPayload.garbageRows`).
   */
  getGarbageRowsApplied(): number {
    return this.garbageRowsApplied;
  }

  // ====== Getters ======

  getGameState(): GameState {
    return {
      board: this.boardManager.getCells(),
      boardWidth: this.width,
      boardHeight: this.height,
      currentPiece: this.currentPiece,
      currentPos: this.currentPos,
      currentRotation: this.currentRotation,
      nextQueue: [...this.nextQueue],
      holdType: this.holdType,
      canHold: this.canHold,
      score: this.score,
      level: this.level,
      linesCleared: this.linesCleared,
      combo: this.combo,
      isRunning: this._isRunning,
      isPaused: this._isPaused,
      isGameOver: this._isGameOver,
      overReason: this._overReason,
      mode: this.mode,
    };
  }

  getNextPieceType(): PieceType {
    return this.nextQueue[0] ?? this.pieceFactory.nextPieceType();
  }

  getNextQueue(): PieceType[] {
    return [...this.nextQueue];
  }

  getHoldType(): PieceType | null {
    return this.holdType;
  }

  canHoldPiece(): boolean {
    return this.canHold;
  }

  getBoardSnapshot(): number[][] {
    return this.boardManager.getSnapshot();
  }

  getCurrentPiece(): Piece | null {
    return this.currentPiece;
  }

  getCurrentPos(): Position {
    return this.currentPos;
  }

  getCurrentRotation(): RotationState {
    return this.currentRotation;
  }

  getScore(): number {
    return this.score;
  }

  getLevel(): number {
    return this.level;
  }

  getLinesCleared(): number {
    return this.linesCleared;
  }

  getCombo(): number {
    return this.combo;
  }

  isRunning(): boolean {
    return this._isRunning;
  }

  isPaused(): boolean {
    return this._isPaused;
  }

  isGameOver(): boolean {
    return this._isGameOver;
  }

  getOverReason(): GameOverReason | null {
    return this._overReason;
  }

  getMode(): GameMode {
    return this.mode;
  }

  // Milliseconds of active play accumulated by the engine (Tick deltas, capped per tick).
  getElapsedMs(): number {
    return this.elapsedMs;
  }

  // Successful placements so far — the global_step of the multiplayer protocol (GDD §2.2).
  getGlobalStep(): number {
    return this.globalStep;
  }

  // Milliseconds of gravity time still unpaid towards the next automatic row.
  getGravityAccumulator(): number {
    return this.gravityAccumulator;
  }

  // Current gravity interval, ms per row, for this level and mode.
  getDropInterval(): number {
    return dropInterval(this.level, this.mode);
  }

  // Milliseconds of active play the grounded piece has already spent in its lock delay.
  getLockAccumulator(): number {
    return this.lockAccumulator;
  }

  // How many lock-delay restarts the grounded piece has already used (max LOCK_CONFIG.maxResets).
  getLockResets(): number {
    return this.lockResets;
  }

}
