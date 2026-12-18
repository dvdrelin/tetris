/**
 * Gem Match POC (design.game/09_DND_ART_AND_GEM_RULES.md §4): the bonus rule scans the locked
 * board for runs of 3+ same-color gems (horizontal / vertical / both diagonals), explodes the
 * row of the run's middle cell in cascade waves, and pays +50 per match times the wave number.
 *
 * These tests pin the rule as specified: direction coverage, maximal-run counting (a 4-run is
 * one match, not two), middle-row choice, deduplicated rows per wave, BoardManager.clearRows
 * collapse semantics, the engine integration (opt-in flag, score, callback, untouched combo/
 * linesCleared) and the default-off behavior that keeps MP replay vanilla.
 */
import { BoardManager } from '@neon-tetris/shared/domain/board';
import {
  findGemMatches,
  planGemWave,
  gemWaveScore,
  GEM_OF_COLOR_INDEX,
  GEM_MATCH_SCORE_PER_MATCH,
} from '@neon-tetris/shared/domain/gem-match';
import { GameEngine } from '@neon-tetris/shared/engine/game-engine';
import { PIECE_SHAPES, buildPiece } from '@neon-tetris/shared/domain/pieces';
import { GameMode, PieceType } from '@neon-tetris/shared/domain/types';
import { CommandType } from '@neon-tetris/shared/cqrs/commands';

const W = 10;
const H = 20;

// Color indexes of PIECE_COLOR_INDEX: 1=I, 2=O, 3=T, 4=S, 5=Z, 6=J, 7=L.
const BLUE = 1; // I / J — sapphire
const RED = 5;  // Z / L — ruby
const PURPLE = 3; // T — amethyst

function board(): BoardManager {
  return new BoardManager(W, H);
}

function paint(b: BoardManager, cells: [number, number][], color: number): void {
  for (const [x, y] of cells) b.setCell(x, y, color, true);
}

describe('findGemMatches', () => {
  test('empty board has no matches', () => {
    expect(findGemMatches(board().getCells())).toEqual([]);
  });

  test('horizontal run of 3 is one match in its row', () => {
    const b = board();
    paint(b, [[3, 19], [4, 19], [5, 19]], RED);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ color: 'red', row: 19 });
    expect(matches[0].cells).toHaveLength(3);
  });

  test('vertical run of 3 explodes the middle cell row', () => {
    const b = board();
    paint(b, [[5, 16], [5, 17], [5, 18]], BLUE);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ color: 'blue', row: 17 });
  });

  test('diagonal up-right run of 3 counts (doc 09 §4.1)', () => {
    const b = board();
    // (2,17) -> (3,16) -> (4,15): dx=+1, dy=-1. Middle cell (3,16) -> row 16.
    paint(b, [[2, 17], [3, 16], [4, 15]], RED);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ color: 'red', row: 16 });
  });

  test('diagonal down-right run of 3 counts (doc 09 §4.1)', () => {
    const b = board();
    // (2,15) -> (3,16) -> (4,17): dx=+1, dy=+1. Middle cell (3,16) -> row 16.
    paint(b, [[2, 15], [3, 16], [4, 17]], BLUE);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ color: 'blue', row: 16 });
  });

  test('run of 2 never matches', () => {
    const b = board();
    paint(b, [[3, 19], [4, 19]], RED);
    expect(findGemMatches(b.getCells())).toEqual([]);
  });

  test('a run of 4 is ONE match, not two overlapping runs of 3', () => {
    const b = board();
    paint(b, [[3, 19], [4, 19], [5, 19], [6, 19]], RED);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(1);
    expect(matches[0].cells).toHaveLength(4);
    // Middle of a 4-run: floor((4-1)/2) = index 1 -> cell (4,19), row 19.
    expect(matches[0].row).toBe(19);
  });

  test('alternating colors break the run', () => {
    const b = board();
    paint(b, [[3, 19], [5, 19]], RED);
    paint(b, [[4, 19]], BLUE);
    expect(findGemMatches(b.getCells())).toEqual([]);
  });

  test('empty cells do not participate (doc 09 §4.1)', () => {
    const b = board();
    // Same gem color in a row but with a gap: no run reaches 3.
    paint(b, [[3, 19], [4, 19], [6, 19]], RED);
    expect(findGemMatches(b.getCells())).toEqual([]);
  });

  test('runs of different colors and directions count independently', () => {
    const b = board();
    // A shared cell can hold only one color, so crossing runs cannot both complete; what
    // matters is that independent runs (different colors, different directions, not touching)
    // are all found: horizontal red in row 17 and vertical blue in column 7.
    paint(b, [[3, 17], [4, 17], [5, 17]], RED);
    paint(b, [[7, 15], [7, 16], [7, 17]], BLUE);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(2);
    expect(matches.map((m) => m.color).sort()).toEqual(['blue', 'red']);
  });

  test('two runs in the same row are two matches on ONE row', () => {
    const b = board();
    paint(b, [[1, 19], [2, 19], [3, 19]], RED);
    paint(b, [[6, 19], [7, 19], [8, 19]], RED);
    const matches = findGemMatches(b.getCells());
    expect(matches).toHaveLength(2);
    const wave = planGemWave(b.getCells())!;
    // Deduplicated: row 19 explodes once even though two matches hit it (§4.3).
    expect(wave.rows).toEqual([19]);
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
});

describe('planGemWave and scoring', () => {
  test('no matches -> null wave', () => {
    const b = board();
    paint(b, [[3, 19]], RED);
    expect(planGemWave(b.getCells())).toBeNull();
  });

  test('cascade: exploding one row completes a vertical run (doc 09 §4.2)', () => {
    const b = board();
    // Row 18: horizontal red run at x=0..2 (the first wave explodes row 18).
    paint(b, [[0, 18], [1, 18], [2, 18]], RED);
    // Column 5: blue at rows 16,17 and 19 — broken by the empty (5,18) cell, so it is NOT a
    // match yet. After row 18 explodes, rows 16/17 shift to 17/18 and the run closes at 19.
    paint(b, [[5, 16], [5, 17], [5, 19]], BLUE);

    const wave1 = planGemWave(b.getCells())!;
    expect(wave1.matches).toHaveLength(1);
    expect(wave1.rows).toEqual([18]);
    b.clearRows(wave1.rows);

    const wave2 = planGemWave(b.getCells())!;
    expect(wave2.matches).toHaveLength(1);
    expect(wave2.matches[0]).toMatchObject({ color: 'blue', row: 18 });
    expect(wave2.rows).toEqual([18]);
    b.clearRows(wave2.rows);

    expect(planGemWave(b.getCells())).toBeNull();

    // Doc 09 §4.5 proposal: +50 per match, multiplied by the wave number.
    expect(gemWaveScore(wave1, 1)).toBe(GEM_MATCH_SCORE_PER_MATCH);
    expect(gemWaveScore(wave2, 2)).toBe(GEM_MATCH_SCORE_PER_MATCH * 2);
    expect(gemWaveScore(wave1, 1) + gemWaveScore(wave2, 2)).toBe(150);
  });
});

describe('BoardManager.clearRows', () => {
  test('explodes a NOT-full row and collapses the stack down', () => {
    const b = board();
    // Row 19: red run plus one stray block elsewhere in the row (the row is not full).
    paint(b, [[3, 19], [4, 19], [5, 19], [8, 19]], RED);
    // Row 18: a block that must fall into row 19 after the explosion.
    paint(b, [[0, 18]], BLUE);

    const removed = b.clearRows([19]);
    expect(removed).toBe(1);
    const snapshot = b.getSnapshot();
    // Old row 18 became the new bottom row.
    expect(snapshot[19][0]).toBe(BLUE);
    // Everything else in the new bottom row is empty; the old row 19 is gone.
    expect(snapshot[19].filter((v) => v !== 0)).toHaveLength(1);
    // The top row is fresh empty space.
    expect(snapshot[0].every((v) => v === 0)).toBe(true);
  });

  test('removes several rows at once, keeping relative order', () => {
    const b = board();
    paint(b, [[0, 19]], RED);
    paint(b, [[1, 18]], BLUE);
    paint(b, [[2, 17]], PURPLE);
    const removed = b.clearRows([17, 19]);
    expect(removed).toBe(2);
    const snapshot = b.getSnapshot();
    // Kept rows: 0..16 and 18 (17 and 19 exploded), two empty rows added on top. So old row 18
    // (blue) becomes the new bottom row 19, old rows 0..16 shift to 2..18, row 1 is fresh space.
    expect(snapshot[19][1]).toBe(BLUE);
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

describe('GameEngine gem-match integration (POC)', () => {
  // Scripted (T first), the same pattern as hardcore-death-reasons.test.ts: the T piece at
  // rotation 0 carries its 3 amethyst cells in shape row 1, so a hard drop onto an empty board
  // locks a horizontal purple run of exactly 3 — the minimum gem match.
  function createEngine(gemMatch: boolean) {
    let index = 0;
    const script = [PieceType.T, PieceType.S, PieceType.Z, PieceType.J, PieceType.L, PieceType.I, PieceType.O];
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

  function forceT(engine: GameEngine, x: number, y: number) {
    (engine as any).currentPiece = buildPiece(PieceType.T, PIECE_SHAPES[PieceType.T][0]);
    (engine as any).currentRotation = { index: 0 };
    (engine as any).currentPos = { x, y };
    (engine as any)._isRunning = true;
    (engine as any)._isGameOver = false;
    (engine as any)._isPaused = false;
  }

  test('opt-in: a hard drop that locks a run of 3 pays +50 and explodes the row', () => {
    const { engine, gemEvents } = createEngine(true);
    forceT(engine, 3, 0);
    const scoreBefore = engine.getGameState().score;
    engine.handleCommand({ type: CommandType.HardDrop });

    // Hard drop from y=0 to y=18: 18 rows * 20 points. The T's bounding box has an empty
    // bottom shape row, so its 3 purple cells land in shape row 1 = board row 19 (the floor).
    // That run explodes for +50; the row was NOT full, so no line-clear score and no combo.
    const state = engine.getGameState();
    expect(state.score).toBe(scoreBefore + 18 * 20 + GEM_MATCH_SCORE_PER_MATCH);
    expect(state.linesCleared).toBe(0);
    expect(state.combo).toBe(0);
    expect(gemEvents).toEqual([{ matches: 1, waves: 1, score: GEM_MATCH_SCORE_PER_MATCH }]);
    // The explosion took row 19 (the run). The T's single top cell (row 18) collapses into the
    // freed bottom row — exactly one purple cell is left, no second match can form from one cell.
    // getGameState() transports Cell objects (the store flattens them to numbers for the DTO).
    const flat = state.board.flat().map((cell) => cell.value).filter((v) => v !== 0);
    expect(flat).toEqual([PURPLE]);
    expect(state.board[19][4].value).toBe(PURPLE);
  });

  test('default (no flag): the rule stays off and the run sits on the board', () => {
    const { engine, gemEvents } = createEngine(false);
    forceT(engine, 3, 0);
    const scoreBefore = engine.getGameState().score;
    engine.handleCommand({ type: CommandType.HardDrop });

    const state = engine.getGameState();
    // Only the hard-drop points: no gem bonus, no explosion.
    expect(state.score).toBe(scoreBefore + 18 * 20);
    expect(gemEvents).toHaveLength(0);
    // The purple run is still there — the vanilla behavior every MP consumer relies on.
    const row = state.board[19];
    expect(row[3].value).toBe(PURPLE);
    expect(row[4].value).toBe(PURPLE);
    expect(row[5].value).toBe(PURPLE);
  });
});
