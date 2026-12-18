/**
 * Gem Match POC (design.game/09_DND_ART_AND_GEM_RULES.md §4), owner-tuned rules:
 *  - min run length is 4 (GEM_MATCH_MIN_RUN), not the doc's 3;
 *  - cross-piece: a match made only of the piece just locked is NOT counted, so a lone I/T/J/L
 *    no longer self-explodes; the bonus stays for alignments between different pieces.
 *
 * These tests pin both conditions, the cascade, clearRows collapse semantics, and the engine
 * integration (regression: lone piece does not explode; positive: a cross-piece 4-run does).
 */
import { BoardManager } from '@neon-tetris/shared/domain/board';
import {
  findGemMatches,
  planGemWave,
  gemWaveScore,
  cellKey,
  GEM_OF_COLOR_INDEX,
  GEM_MATCH_SCORE_PER_MATCH,
  GEM_MATCH_MIN_RUN,
} from '@neon-tetris/shared/domain/gem-match';
import { GameEngine } from '@neon-tetris/shared/engine/game-engine';
import { PIECE_SHAPES, buildPiece } from '@neon-tetris/shared/domain/pieces';
import { GameMode, PieceType } from '@neon-tetris/shared/domain/types';
import { CommandType } from '@neon-tetris/shared/cqrs/commands';

const W = 10;
const H = 20;

// PIECE_COLOR_INDEX values; gem colors: 1(I)=blue, 6(J)=blue, 3(T)=purple, 5(Z)=red.
const I_BLUE = 1;
const J_BLUE = 6;
const RED = 5;
const PURPLE = 3;

function board(): BoardManager {
  return new BoardManager(W, H);
}

function paint(b: BoardManager, cells: [number, number][], color: number): void {
  for (const [x, y] of cells) b.setCell(x, y, color, true);
}

describe('findGemMatches (min run 4)', () => {
  test('empty board has no matches', () => {
    expect(findGemMatches(board().getCells())).toEqual([]);
  });

  test('threshold is 4: a run of 3 never matches', () => {
    const b = board();
    paint(b, [[3, 19], [4, 19], [5, 19]], RED);
    expect(findGemMatches(b.getCells())).toEqual([]);
    expect(GEM_MATCH_MIN_RUN).toBe(4);
  });

  test('horizontal run of 4 is one match in its row', () => {
    const b = board();
    paint(b, [[3, 19], [4, 19], [5, 19], [6, 19]], RED);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ color: 'red', row: 19 });
    expect(matches[0].cells).toHaveLength(4);
  });

  test('vertical run of 4 explodes the middle cell row', () => {
    const b = board();
    paint(b, [[5, 16], [5, 17], [5, 18], [5, 19]], PURPLE);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(1);
    // Middle of a 4-run: floor((4-1)/2)=1 -> second cell (5,17).
    expect(matches[0].row).toBe(17);
  });

  test('diagonal run of 4 counts', () => {
    const b = board();
    paint(b, [[2, 16], [3, 17], [4, 18], [5, 19]], RED);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(1);
    expect(matches[0].cells).toHaveLength(4);
  });

  test('a run of 5 is ONE match, not two overlapping runs', () => {
    const b = board();
    paint(b, [[3, 19], [4, 19], [5, 19], [6, 19], [7, 19]], RED);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(1);
    expect(matches[0].cells).toHaveLength(5);
  });

  test('alternating colors break the run', () => {
    const b = board();
    paint(b, [[3, 19], [4, 19], [5, 19], [6, 19]], RED);
    paint(b, [[5, 19]], PURPLE);
    expect(findGemMatches(b.getCells())).toEqual([]);
  });

  test('empty cells do not participate', () => {
    const b = board();
    paint(b, [[3, 19], [4, 19], [6, 19], [7, 19]], RED); // gap at 5
    expect(findGemMatches(b.getCells())).toEqual([]);
  });

  test('cross-piece: a run made only of the locked piece is excluded', () => {
    const b = board();
    paint(b, [[3, 19], [4, 19], [5, 19], [6, 19]], RED);
    const self = new Set(['3,19', '4,19', '5,19', '6,19']);
    expect(findGemMatches(b.getCells(), undefined, self)).toEqual([]);
  });

  test('cross-piece: a run that includes a pre-existing cell is counted', () => {
    const b = board();
    // Pre-existing cell at (3,19); the locked piece contributes (4..6,19).
    paint(b, [[3, 19], [4, 19], [5, 19], [6, 19]], RED);
    const self = new Set(['4,19', '5,19', '6,19']);
    const matches = findGemMatches(b.getCells(), undefined, self);
    expect(matches).toHaveLength(1);
    expect(matches[0].cells).toHaveLength(4);
  });

  test('gem colors follow the doc 09 §1 table', () => {
    expect(GEM_OF_COLOR_INDEX[1]).toBe('blue');   // I
    expect(GEM_OF_COLOR_INDEX[2]).toBe('green');  // O
    expect(GEM_OF_COLOR_INDEX[3]).toBe('purple'); // T
    expect(GEM_OF_COLOR_INDEX[4]).toBe('green');  // S
    expect(GEM_OF_COLOR_INDEX[5]).toBe('red');    // Z
    expect(GEM_OF_COLOR_INDEX[6]).toBe('blue');   // J
    expect(GEM_OF_COLOR_INDEX[7]).toBe('red');    // L
  });

  test('cellKey is x,y', () => {
    expect(cellKey(3, 19)).toBe('3,19');
  });
});

describe('planGemWave, cascade and scoring', () => {
  test('no matches -> null wave', () => {
    const b = board();
    paint(b, [[3, 19]], RED);
    expect(planGemWave(b.getCells())).toBeNull();
  });

  test('cascade: exploding one row completes a vertical run of 4', () => {
    const b = board();
    // Row 18: horizontal red run of 4 at x=0..3 (wave 1 explodes row 18).
    paint(b, [[0, 18], [1, 18], [2, 18], [3, 18]], RED);
    // Column 5: purple at rows 15,16,17 and 19 — broken by the empty (5,18), so NOT a match yet.
    paint(b, [[5, 15], [5, 16], [5, 17], [5, 19]], PURPLE);

    const wave1 = planGemWave(b.getCells())!;
    expect(wave1.matches).toHaveLength(1);
    expect(wave1.rows).toEqual([18]);
    b.clearRows(wave1.rows);

    // After row 18 explodes, purple 15/16/17 shift to 16/17/18 and join 19 -> vertical 4-run.
    const wave2 = planGemWave(b.getCells())!;
    expect(wave2.matches).toHaveLength(1);
    expect(wave2.matches[0]).toMatchObject({ color: 'purple', row: 17 });
    b.clearRows(wave2.rows);

    expect(planGemWave(b.getCells())).toBeNull();
    expect(gemWaveScore(wave1, 1)).toBe(GEM_MATCH_SCORE_PER_MATCH);
    expect(gemWaveScore(wave2, 2)).toBe(GEM_MATCH_SCORE_PER_MATCH * 2);
  });
});

describe('BoardManager.clearRows', () => {
  test('explodes a NOT-full row and collapses the stack down', () => {
    const b = board();
    paint(b, [[3, 19], [4, 19], [5, 19], [8, 19]], RED);
    paint(b, [[0, 18]], PURPLE);
    const removed = b.clearRows([19]);
    expect(removed).toBe(1);
    const snapshot = b.getSnapshot();
    expect(snapshot[19][0]).toBe(PURPLE);
    expect(snapshot[19].filter((v) => v !== 0)).toHaveLength(1);
    expect(snapshot[0].every((v) => v === 0)).toBe(true);
  });

  test('removes several rows at once, keeping relative order', () => {
    const b = board();
    paint(b, [[0, 19]], RED);
    paint(b, [[1, 18]], PURPLE);
    paint(b, [[2, 17]], I_BLUE);
    const removed = b.clearRows([17, 19]);
    expect(removed).toBe(2);
    const snapshot = b.getSnapshot();
    expect(snapshot[19][1]).toBe(PURPLE);
    expect(snapshot[18].every((v) => v === 0)).toBe(true);
    expect(snapshot[1].every((v) => v === 0)).toBe(true);
  });

  test('empty or out-of-range row lists are no-ops', () => {
    const b = board();
    paint(b, [[3, 19]], RED);
    const before = b.getSnapshot();
    expect(b.clearRows([])).toBe(0);
    expect(b.clearRows([-1, 25])).toBe(0);
    expect(b.getSnapshot()).toEqual(before);
  });
});

describe('GameEngine gem-match integration (POC, owner-tuned)', () => {
  function createEngine(gemMatch: boolean, firstPiece: PieceType) {
    let index = 0;
    const script = [firstPiece, PieceType.S, PieceType.Z, PieceType.J, PieceType.L, PieceType.I, PieceType.O];
    const gemEvents: { matches: number; waves: number; score: number }[] = [];
    const engine = new GameEngine(
      {
        onStateChange: () => {},
        onLineClear: () => {},
        onGameOver: () => {},
        onGemMatch: (info) => gemEvents.push({ ...info }),
      },
      { gemMatch },
    );
    (engine as any).boardManager = new BoardManager(W, H);
    (engine as any).width = W;
    (engine as any).height = H;
    (engine as any).pieceFactory = {
      nextPieceType: () => script[index++ % script.length],
      createPiece: (type: PieceType) => buildPiece(type, PIECE_SHAPES[type][0]),
    };
    engine.handleCommand({ type: CommandType.StartGame, payload: { mode: GameMode.Arcade } });
    return { engine, gemEvents };
  }

  function force(engine: GameEngine, type: PieceType, x: number, y: number) {
    (engine as any).currentPiece = buildPiece(type, PIECE_SHAPES[type][0]);
    (engine as any).currentRotation = { index: 0 };
    (engine as any).currentPos = { x, y };
    (engine as any)._isRunning = true;
    (engine as any)._isGameOver = false;
    (engine as any)._isPaused = false;
  }

  test('regression: a lone I-piece does NOT self-explode (cross-piece)', () => {
    const { engine, gemEvents } = createEngine(true, PieceType.I);
    force(engine, PieceType.I, 3, 0);
    const before = engine.getGameState().score;
    engine.handleCommand({ type: CommandType.HardDrop });
    const state = engine.getGameState();
    // I lands as a horizontal 4-run but it is entirely the locked piece -> excluded.
    expect(gemEvents).toHaveLength(0);
    expect(state.score).toBe(before + 18 * 20);
    expect(state.board.flat().filter((c) => c.value !== 0)).toHaveLength(4);
  });

  test('positive: a cross-piece 4-run explodes and pays +50', () => {
    const { engine, gemEvents } = createEngine(true, PieceType.J);
    // Pre-place three blue cells at row 19, x=0..2 (old cells).
    const mgr = (engine as any).boardManager as BoardManager;
    mgr.setCell(0, 19, I_BLUE, true);
    mgr.setCell(1, 19, I_BLUE, true);
    mgr.setCell(2, 19, I_BLUE, true);
    // J is also blue; dropped at x=3 its bottom row lands at row 19 x=3..5, completing a
    // horizontal blue run of 6 that includes old cells -> cross-piece satisfied, run >= 4.
    force(engine, PieceType.J, 3, 0);
    const before = engine.getGameState().score;
    engine.handleCommand({ type: CommandType.HardDrop });
    const state = engine.getGameState();
    expect(gemEvents).toEqual([{ matches: 1, waves: 1, score: GEM_MATCH_SCORE_PER_MATCH, rows: [19] }]);
    expect(state.score).toBe(before + 18 * 20 + GEM_MATCH_SCORE_PER_MATCH);
    // Row 19 exploded; J's single top cell (row 18) collapses into the freed bottom row.
    expect(state.board.flat().filter((c) => c.value !== 0)).toHaveLength(1);
  });

  test('default (no flag): the rule stays off', () => {
    const { engine, gemEvents } = createEngine(false, PieceType.J);
    force(engine, PieceType.J, 3, 0);
    const before = engine.getGameState().score;
    engine.handleCommand({ type: CommandType.HardDrop });
    expect(gemEvents).toHaveLength(0);
    expect(engine.getGameState().score).toBe(before + 18 * 20);
  });
});