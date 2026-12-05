// MP block D — MatchState: the server-side replay. Attack tables (02_GAME_CONFIG.json),
// combo multipliers with ceil, perfect-clear bonus + immunity, counteract, the per-player
// garbage cap, and the anti-desync verification (bag identity incl. hold, bounds, support,
// honest clear counts, strict step order).
import { PieceFactoryProvider, GAME_CONFIG, CLEAR_SCORES, type TargetingMode } from '@neon-tetris/shared'
import { MatchState } from '../../src/services/matchState'

const W = GAME_CONFIG.boardWidth
const H = GAME_CONFIG.boardHeight

let clock = 1000
const now = () => clock
const fixedRng = () => 0.5 // hole at column 5, garbage color 4 — deterministic rows

// Block E: the attack-pipeline tests below are about the *math* (delay, combo, perfect, counteract,
// cap) for a single attacker vs a single victim. `all` queues to every alive opponent immediately —
// for one opponent that is exactly the pre-block-E behaviour they assert. Victim *selection*
// (`top`/`random`) and elimination get their own describe at the bottom of the file.
function makeState(verify = false, seed = 12345, targeting: TargetingMode = 'all'): MatchState {
  clock = 1000
  return new MatchState(['A', 'B'], seed, now, fixedRng, verify, targeting)
}

function emptyGrid(): number[][] {
  return Array.from({ length: H }, () => Array(W).fill(0))
}

/** Fill the given bottom rows in columns [0, untilCol). */
function fillBottomRows(grid: number[][], rowCount: number, untilCol: number): number[][] {
  for (let i = 0; i < rowCount; i++) {
    for (let x = 0; x < untilCol; x++) grid[H - 1 - i][x] = 1
  }
  return grid
}

const lock = (step: number, pieceType: any, x: number, y: number, rotation: number, linesCleared: number, extra?: object) => ({
  globalStep: step, pieceType, x, y, rotation, linesCleared, ...extra,
})

function pendingRowCount(state: MatchState, playerId: string): number {
  return state.pendingFor(playerId).reduce((s, a) => s + a.rows.length, 0)
}

describe('attack pipeline (verify disabled, boards set up directly)', () => {
  test('tetris sends 7 garbage rows after a 900 ms queue delay, each with one hole', () => {
    const state = makeState()
    const grid = fillBottomRows(emptyGrid(), 4, 9)
    grid[15][0] = 1 // a survivor above the cleared rows: this tetris is not a perfect clear
    state.debugInjectBoard('A', grid)
    const verdict = state.applyLock('A', lock(1, 'I', 7, 16, 1, 4))
    expect(verdict.accepted).toBe(true)
    if (!verdict.accepted) return
    expect(verdict.cleared).toBe(4)
    expect(verdict.sentTo).toEqual([{ playerId: 'B', lines: 7, applyAt: 1900 }])
    // Что реально сгенерировано — в том же вердикте: лог пишет эти ряды, и реплей по им сверяет
    // содержимое мусорки, вместо того чтобы перегенерировать своё.
    expect(verdict.scheduled).toHaveLength(1)
    expect(verdict.scheduled[0].victimId).toBe('B')
    expect(verdict.scheduled[0].applyAt).toBe(1900)
    expect(verdict.cancelled).toEqual([])

    expect(pendingRowCount(state, 'B')).toBe(7)
    expect(state.takeDueArrivals('B', 1899).delivered).toHaveLength(0)
    const due = state.takeDueArrivals('B', 1900).delivered
    expect(due).toHaveLength(1)
    expect(due[0].rows).toHaveLength(7)
    expect(due[0].rows).toEqual(verdict.scheduled[0].rows) // handout matches what was scheduled
    for (const row of due[0].rows) {
      expect(row).toHaveLength(W)
      expect(row[5]).toBe(0) // the fixed rng put every hole at column 5
      expect(row.filter((v: number) => v !== 0)).toHaveLength(W - 1)
    }
    // Delivered arrivals leave the queue.
    expect(pendingRowCount(state, 'B')).toBe(0)
  })

  test('combo multiplier applies from the second clear with ceil rounding', () => {
    const state = makeState()
    // First single: base 1 × 1.0 → 1 row.
    state.debugInjectBoard('A', fillBottomRows(emptyGrid(), 1, 7))
    expect(state.applyLock('A', lock(1, 'L', 7, 18, 0, 1)).accepted).toBe(true)
    expect(pendingRowCount(state, 'B')).toBe(1)
    // Second single: 1 × 1.25 = 1.25 → ceil → 2 rows (queue delay 400 for singles).
    state.debugInjectBoard('A', fillBottomRows(emptyGrid(), 1, 7))
    const v2 = state.applyLock('A', lock(2, 'L', 7, 18, 0, 1))
    expect(v2.accepted).toBe(true)
    if (!v2.accepted) return
    expect(v2.sentTo[0].lines).toBe(2)
    expect(pendingRowCount(state, 'B')).toBe(3)
  })

  test('perfect clear adds the +10 bonus, pushes the delay to 1200 ms and grants 1 s immunity', () => {
    const state = makeState()
    // An O-piece completes two full rows and sits entirely inside them — after the double
    // clear the board is empty: a true perfect clear.
    state.debugInjectBoard('A', fillBottomRows(emptyGrid(), 2, 8))
    const v = state.applyLock('A', lock(1, 'O', 8, 18, 0, 2))
    expect(v.accepted).toBe(true)
    if (!v.accepted) return
    expect(v.perfect).toBe(true)
    expect(v.sentTo[0].lines).toBe(12) // ceil(2 base × 1.0) + 10 perfect-clear bonus
    expect(v.sentTo[0].applyAt).toBe(2200) // 1000 + 1200 (perfect delay)

    // B answers with a single at t=1100 → 1 row scheduled for A at 1500.
    clock = 1100
    state.debugInjectBoard('B', fillBottomRows(emptyGrid(), 1, 7))
    expect(state.applyLock('B', lock(1, 'L', 7, 18, 0, 1)).accepted).toBe(true)
    // A's perfect clear at t=1000 covers arrivals landing until 2000 → the 1500 row is absorbed.
    const absorbed = state.takeDueArrivals('A', 1500)
    expect(absorbed.delivered).toHaveLength(0)
    // Иммунитет тоже должен быть виден: эти ряды потратили RNG матча, и реплей без этой строки
    // не понимает, почему его мусорка пошла дальше.
    expect(absorbed.cancelled).toEqual([{ victimId: 'A', by: 'immunity', count: 1, rows: expect.any(Array) }])
    expect(pendingRowCount(state, 'A')).toBe(0)
  })

  test('counteract: a self-clear cancels the oldest incoming garbage (ratio 1, whole arrivals)', () => {
    const state = makeState()
    const grid = fillBottomRows(emptyGrid(), 4, 9)
    grid[15][0] = 1 // not a perfect clear — 7 plain tetris rows
    state.debugInjectBoard('A', grid)
    const first = state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)) // 7 rows against B
    expect(pendingRowCount(state, 'B')).toBe(7)
    clock = 1300
    state.debugInjectBoard('B', fillBottomRows(emptyGrid(), 1, 7))
    const second = state.applyLock('B', lock(1, 'L', 7, 18, 0, 1)) // B clears 1 → cancels the pending arrival
    expect(pendingRowCount(state, 'B')).toBe(0)
    if (!second.accepted) throw new Error('expected the lock to be accepted')
    expect(second.cancelled).toHaveLength(1)
    expect(second.cancelled[0]).toMatchObject({ victimId: 'B', by: 'counteract', count: 7 })
    expect(second.cancelled[0].rows).toEqual(first.accepted ? first.scheduled[0].rows : [])
  })

  test('the per-player pending garbage cap (20 rows) clamps what can be stacked', () => {
    const state = makeState()
    let steps = 1
    for (let i = 0; i < 15; i++) {
      state.debugInjectBoard('A', fillBottomRows(emptyGrid(), 1, 7))
      const v = state.applyLock('A', lock(steps++, 'L', 7, 18, 0, 1))
      expect(v.accepted).toBe(true)
    }
    expect(pendingRowCount(state, 'B')).toBe(20)
  })
})

describe('piece_lock verification (verify enabled, seeded bag)', () => {
  const SEED = 777
  function bag(n: number) {
    const f = new PieceFactoryProvider({ seed: SEED })
    return Array.from({ length: n }, () => f.nextPieceType())
  }
  const floorY = (type: any) => {
    const shape = (require('@neon-tetris/shared').PIECE_SHAPES as any)[type][0]
    let maxRow = 0
    for (let r = 0; r < shape.length; r++) for (let c = 0; c < shape[r].length; c++) if (shape[r][c]) maxRow = Math.max(maxRow, r)
    return H - 1 - maxRow
  }

  test('the bag-order piece is accepted; the wrong piece or a step gap is rejected', () => {
    const state = makeState(true, SEED)
    const types = bag(3)
    expect(state.applyLock('A', lock(1, types[0], 0, floorY(types[0]), 0, 0)).accepted).toBe(true)
    // Wrong piece (not spawned, not held).
    const wrong = types[0] === 'O' ? 'I' : 'O'
    expect(state.applyLock('A', lock(2, wrong, 4, floorY(wrong), 0, 0)).accepted).toBe(false)
    // Skipped step.
    const v = state.applyLock('A', lock(5, types[1], 4, floorY(types[1]), 0, 0))
    expect(v.accepted).toBe(false)
    if (!v.accepted) expect(v.violation).toMatch(/step/)
  })

  test('hold on an empty slot needs holdExtra so the mirror consumes the extra pull', () => {
    const state = makeState(true, SEED)
    const types = bag(4)
    // Step 1 with a hold press on the empty slot: the engine handed over types[1] already.
    const v1 = state.applyLock('A', lock(1, types[1], 0, floorY(types[1]), 0, 0, { holdExtra: true }))
    expect(v1.accepted).toBe(true)
    if (!v1.accepted) return
    state.debugInjectBoard('A', emptyGrid()) // fresh canvas per lock; the step counter survives
    // Step 2: the player presses hold again (slot is filled this time, so no extra pull):
    // the hand becomes the originally spawned types[0], remembered in the hold slot.
    const v2 = state.applyLock('A', lock(2, types[0], 0, floorY(types[0]), 0, 0))
    expect(v2.accepted).toBe(true)
    state.debugInjectBoard('A', emptyGrid())
    // Step 3 without any hold: the next bag piece (types[3]) is the hand.
    const v3 = state.applyLock('A', lock(3, types[3], 0, floorY(types[3]), 0, 0))
    expect(v3.accepted).toBe(true)
  })

  test('floating pieces, overlaps and fake clear counts never pass', () => {
    const state = makeState(true, SEED)
    const types = bag(2)
    // Floating: same piece but hovering mid-board over an empty floor.
    const fv = state.applyLock('A', lock(1, types[0], 0, 5, 0, 0))
    expect(fv.accepted).toBe(false)
    if (!fv.accepted) expect(fv.violation).toMatch(/floating/)
    // Honest placement, then a duplicate at the same spot.
    expect(state.applyLock('A', lock(1, types[0], 0, floorY(types[0]), 0, 0)).accepted).toBe(true)
    const dup = state.applyLock('A', lock(2, types[1], 0, floorY(types[1]), 0, 0))
    expect(dup.accepted).toBe(false)
    if (!dup.accepted) expect(dup.violation).toMatch(/overlap|floating/)
    // Fake clear: an honest second-board lock claiming a clear that did not happen.
    const state2 = makeState(true, SEED)
    const fv2 = state2.applyLock('A', lock(1, types[0], 0, floorY(types[0]), 0, 1))
    expect(fv2.accepted).toBe(false)
    if (!fv2.accepted) expect(fv2.violation).toMatch(/lines/)
  })
})

// The bug this section exists for: the replay board used to stay clean while the real boards were
// full of attack rows, so an honest lock resting on garbage read as 'floating' to the server —
// the player died right after a legal drop and the match closed as a forfeit.
describe('garbage state of the replay board (reported garbageRows counter)', () => {
  /** A tetris by A: 7 garbage rows scheduled against B, landing at t=1900. */
  function attack(state: MatchState): void {
    const grid = fillBottomRows(emptyGrid(), 4, 9)
    grid[15][0] = 1 // a survivor above the cleared rows: not a perfect clear
    state.debugInjectBoard('A', grid)
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true)
  }

  test('a lock resting on delivered garbage is accepted once the report says the rows landed', () => {
    const state = makeState()
    attack(state)
    clock = 1900
    expect(state.takeDueArrivals('B', 1900).delivered).toHaveLength(1) // the sweep handed the rows to B

    // B's honest placement: an O resting on the garbage surface (rows 13..19 are garbage with the
    // fixed rng's hole at column 5). Without the counter the server sees an empty board.
    const without = state.applyLock('B', lock(1, 'O', 5, 11, 0, 0))
    expect(without.accepted).toBe(false)
    if (!without.accepted) expect(without.violation).toMatch(/floating/)

    const v = state.applyLock('B', lock(1, 'O', 5, 11, 0, 0, { garbageRows: 7 }))
    expect(v.accepted).toBe(true)
    if (!v.accepted) return
    expect(v.appliedGarbage).toHaveLength(1)
    expect(v.appliedGarbage[0]).toHaveLength(7)

    // The replay board now carries what B's real board carries.
    const board = state.debugBoardSnapshot('B')
    expect(board).not.toBeNull()
    expect(board![19][0]).toBe(4) // garbage row (fixed rng colour 4), hole at column 5
    expect(board![19][5]).toBe(0)
    expect(board![13].every((v2, x) => (x === 5 ? v2 === 0 : v2 === 4))).toBe(true)
    expect(board![11][5]).not.toBe(0) // B's own O sits on top of the garbage
  })

  test('rows that were never handed out cannot be conjured onto the board by a counter', () => {
    const state = makeState()
    attack(state) // scheduled at t=1900, but the sweep never ran
    // B claims to have absorbed 7 rows the server has not delivered: clamped to zero.
    const v = state.applyLock('B', lock(1, 'O', 5, 11, 0, 0, { garbageRows: 7 }))
    expect(v.accepted).toBe(false)
    if (!v.accepted) expect(v.violation).toMatch(/floating/)
    // And the honest path still works once the rows really arrive.
    expect(state.takeDueArrivals('B', 1900).delivered).toHaveLength(1)
    expect(state.applyLock('B', lock(1, 'O', 5, 11, 0, 0, { garbageRows: 7 })).accepted).toBe(true)
  })

  test('a mid-match rejoin hands the pending rows over, and they absorb on the next report', () => {
    const state = makeState()
    attack(state)
    clock = 1900
    // A rejoin claims every still-pending arrival; the client inserts them immediately.
    expect(state.claimAllArrivals('B')).toHaveLength(1)
    expect(state.applyLock('B', lock(1, 'O', 5, 11, 0, 0, { garbageRows: 7 })).accepted).toBe(true)
  })

  test('a counter that overstates the truth absorbs only what exists and stays accepted', () => {
    const state = makeState()
    attack(state)
    clock = 1900
    state.takeDueArrivals('B', 1900)
    // 999 claimed, 7 delivered: the replay applies the 7 (extra rows would only hurt their owner).
    const v = state.applyLock('B', lock(1, 'O', 5, 11, 0, 0, { garbageRows: 999 }))
    expect(v.accepted).toBe(true)
    if (!v.accepted) return
    expect(v.appliedGarbage[0]).toHaveLength(7)
  })
})

// Block E (GDD §1.3, §3.2): multi-player attack targeting and elimination. `top`/`random` pick the
// victim when the attack *fires* (the ranking may have moved since the lock); `all` duplicates to
// every alive opponent at lock time; an eliminated seat receives nothing and its own attacks die.
// Block G (docs/PLAN_BLOCK_G.md): the per-player certified counters — perfect clears (profile
// field + the +10 EXP bonus each), garbage rows actually sent (cap-trimmed; cancelled excluded)
// and rows the player neutralised (counteract + PC immunity; elimination cancels are NOT
// nullifications). Same board staging as the attack-pipeline tests above.
describe('block G: certified per-player counters', () => {
  /** A tetris board: four full rows cleared by a vertical I, one survivor above (not a PC). */
  function tetrisBoard(): number[][] {
    const grid = fillBottomRows(emptyGrid(), 4, 9)
    grid[15][0] = 1
    return grid
  }

  /** The PC setup from the attack-pipeline tests: an O completes two rows and empties the board. */
  function pcLock(state: MatchState, step: number): void {
    state.debugInjectBoard('A', fillBottomRows(emptyGrid(), 2, 8))
    expect(state.applyLock('A', lock(step, 'O', 8, 18, 0, 2)).accepted).toBe(true)
  }

  test('perfect clear increments the PC counter; a clear with a survivor does not', () => {
    const state = makeState()
    pcLock(state, 1)
    expect(state.certifiedPerfectClears('A')).toBe(1)
    expect(state.certifiedPerfectClears('B')).toBe(0)
    // A tetris that leaves a survivor above the cleared rows is a clear, not a perfect clear.
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(2, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    expect(state.certifiedPerfectClears('A')).toBe(1)
  })

  test('two perfect clears accumulate', () => {
    const state = makeState()
    pcLock(state, 1)
    pcLock(state, 2)
    expect(state.certifiedPerfectClears('A')).toBe(2)
  })

  test('sent rows count at scheduling in the all branch, cap-trimmed to what actually lands', () => {
    const state = makeState() // targeting 'all': rows are queued to B at lock time
    expect(state.certifiedAttacksSent('A')).toBe(0)
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    expect(state.certifiedAttacksSent('A')).toBe(7)
    expect(state.certifiedAttacksSent('B')).toBe(0)
    // Combo tetrides 2 and 3 (9 + 11 rows) run into the 20-row pending cap: only 4 of the 11 land.
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(2, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    expect(state.certifiedAttacksSent('A')).toBe(16)
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(3, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    expect(state.certifiedAttacksSent('A')).toBe(20) // 7 + 9 + 4: the cap-cut 7 rows were never sent
    expect(pendingRowCount(state, 'B')).toBe(20)
  })

  test('deferred attacks count only after they fire, with the cap applied at fire time', () => {
    const state = makeState(false, 12345, 'top')
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    expect(state.certifiedAttacksSent('A')).toBe(0) // nothing fired yet
    clock = 1900
    const { resolved } = state.resolveDueAttacks(1900)
    expect(resolved).toHaveLength(1)
    expect(state.certifiedAttacksSent('A')).toBe(7)
  })

  test('counteract counts the cancelled arrival rows as the defender\'s nullification', () => {
    const state = makeState()
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true) // 7 rows to B at t=1900
    expect(state.certifiedAttacksNullified('B')).toBe(0)
    state.debugInjectBoard('B', fillBottomRows(emptyGrid(), 1, 7))
    clock = 1300
    const v = state.applyLock('B', lock(1, 'L', 7, 18, 0, 1)) // self-clear cancels the pending arrival
    expect(v.accepted).toBe(true)
    expect(state.certifiedAttacksNullified('B')).toBe(7)
    expect(state.certifiedAttacksNullified('A')).toBe(0)
  })

  test('perfect-clear immunity drops count as the victim\'s nullification', () => {
    const state = makeState()
    pcLock(state, 1) // A's PC at t=1000 → immunity window until t=2000
    clock = 1100
    state.debugInjectBoard('B', fillBottomRows(emptyGrid(), 1, 7))
    expect(state.applyLock('B', lock(1, 'L', 7, 18, 0, 1)).accepted).toBe(true) // 1 row to A at t=1500
    const absorbed = state.takeDueArrivals('A', 1500)
    expect(absorbed.delivered).toHaveLength(0)
    expect(absorbed.cancelled).toHaveLength(1)
    expect(state.certifiedAttacksNullified('A')).toBe(1)
  })

  test('elimination neither changes sent counters nor counts as nullification', () => {
    const state = makeState()
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true) // 7 rows to B
    state.eliminatePlayer('B')
    expect(state.certifiedAttacksSent('A')).toBe(7) // counted when the rows were scheduled; not retroactive
    expect(state.certifiedAttacksNullified('B')).toBe(0) // 'eliminated' cancels are not player nullifications
  })

  test('unknown seats read as null, like certifiedLines', () => {
    const state = makeState()
    expect(state.certifiedPerfectClears('ghost')).toBeNull()
    expect(state.certifiedAttacksSent('ghost')).toBeNull()
    expect(state.certifiedAttacksNullified('ghost')).toBeNull()
  })
})

// Block H (docs/PLAN_BLOCK_H.md): the §1.1 clear points are certified per seat by the replay
// (clearScore 1/3/6/12), and the ElimBonus attribution — the last attacker behind the garbage
// that reached the victim's queue (both the deferred-fire and the 'all' paths).
describe('block H: clear score and elimination attribution', () => {
  /** A tetris board: four near-full rows (column 9 empty), a vertical I at x=7 (=column 9)
   *  completes them — a 4-line clear with a survivor above (not a perfect clear). */
  function tetrisBoard(): number[][] {
    const grid = fillBottomRows(emptyGrid(), 4, 9)
    grid[15][0] = 1
    return grid
  }

  test('the §1.1 constants are the approved table', () => {
    expect(CLEAR_SCORES).toEqual([0, 1, 3, 6, 12])
  })

  test('clearScore accumulates 1/3/6/12 across locks', () => {
    const state = makeState()
    expect(state.certifiedClearScore('A')).toBe(0)
    // 1 line: the bottom row is near-full (cols 0-7), the O completes it at cols 8-9.
    state.debugInjectBoard('A', fillBottomRows(emptyGrid(), 1, 8))
    expect(state.applyLock('A', lock(1, 'O', 8, 18, 0, 1)).accepted).toBe(true)
    expect(state.certifiedClearScore('A')).toBe(1)
    // 2 lines: rows 18-19 near-full (col 9 empty), the vertical I closes both.
    state.debugInjectBoard('A', fillBottomRows(emptyGrid(), 2, 9))
    expect(state.applyLock('A', lock(2, 'I', 7, 16, 1, 2)).accepted).toBe(true)
    expect(state.certifiedClearScore('A')).toBe(1 + 3)
    // 3 lines.
    state.debugInjectBoard('A', fillBottomRows(emptyGrid(), 3, 9))
    expect(state.applyLock('A', lock(3, 'I', 7, 16, 1, 3)).accepted).toBe(true)
    expect(state.certifiedClearScore('A')).toBe(1 + 3 + 6)
    // 4 lines (the tetris board with a survivor — a clear, not a PC).
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(4, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    expect(state.certifiedClearScore('A')).toBe(1 + 3 + 6 + 12)
    expect(state.certifiedClearScore('B')).toBe(0)
  })

  test('a deferred attack attributes its victim once it fires', () => {
    const state = makeState(false, 12345, 'top')
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    expect(state.lastGarbageAttacker('B')).toBeNull() // nothing fired yet
    clock = 1900
    expect(state.resolveDueAttacks(1900).resolved).toHaveLength(1)
    expect(state.lastGarbageAttacker('B')).toBe('A')
  })

  test('the all branch attributes immediately at lock time', () => {
    const state = makeState() // targeting 'all'
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    expect(state.lastGarbageAttacker('B')).toBe('A')
    expect(state.lastGarbageAttacker('A')).toBeNull()
  })

  test('the last attacker behind the garbage wins the attribution', () => {
    const state = new MatchState(['A', 'B', 'C'], 12345, now, fixedRng, false, 'all')
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true) // A -> B, C
    state.debugInjectBoard('C', tetrisBoard())
    expect(state.applyLock('C', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true) // C -> A, B (steps are per-seat)
    expect(state.lastGarbageAttacker('B')).toBe('C') // C's rows landed after A's
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(2, 'I', 7, 16, 1, 4)).accepted).toBe(true) // A -> B, C again
    expect(state.lastGarbageAttacker('B')).toBe('A') // the last one wins
    expect(state.lastGarbageAttacker('A')).toBe('C')
  })

  test('no garbage means no attribution — even after a clearless lock', () => {
    const state = makeState()
    expect(state.lastGarbageAttacker('A')).toBeNull()
    expect(state.lastGarbageAttacker('B')).toBeNull()
    expect(state.applyLock('A', lock(1, 'O', 0, 18, 0, 0)).accepted).toBe(true) // clears nothing
    expect(state.lastGarbageAttacker('B')).toBeNull()
  })

  test('eliminating the victim does not erase its attribution (the verdict still reads it)', () => {
    const state = makeState()
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    state.eliminatePlayer('B')
    expect(state.lastGarbageAttacker('B')).toBe('A')
  })

  test('unknown seats read as null, not a crash', () => {
    const state = makeState()
    expect(state.certifiedClearScore('nobody')).toBeNull()
    expect(state.lastGarbageAttacker('nobody')).toBeNull()
  })
})

describe('block E: targeting and elimination', () => {
  function state3(targeting: TargetingMode, seed = 12345): MatchState {
    clock = 1000
    return new MatchState(['A', 'B', 'C'], seed, now, fixedRng, false, targeting)
  }

  /** A's tetris board: four full rows cleared by a vertical I at x=7, one survivor above (not a PC). */
  function tetrisBoard(): number[][] {
    const grid = fillBottomRows(emptyGrid(), 4, 9)
    grid[15][0] = 1
    return grid
  }

  const resolvedRows = (resolved: { rows: number[][] }[]): number =>
    resolved.reduce((n, r) => n + r.rows.length, 0)

  test('top: the victim is the leader at fire time, not at lock time', () => {
    const state = state3('top')
    state.debugInjectBoard('A', tetrisBoard())
    const v = state.applyLock('A', lock(1, 'I', 7, 16, 1, 4))
    expect(v.accepted).toBe(true)
    // Deferred: no victim yet, nothing queued against anyone.
    expect(v.sentTo).toEqual([])
    expect(state.pendingFor('B')).toHaveLength(0)
    expect(state.pendingFor('C')).toHaveLength(0)

    // Between the lock and the shot, C overtakes B — C is the leader among the alive non-attackers.
    state.debugSetLines('B', 2)
    state.debugSetLines('C', 9)
    clock = 1900
    const { resolved } = state.resolveDueAttacks(1900)
    expect(resolved).toHaveLength(1)
    expect(resolved[0].victimId).toBe('C')
    expect(pendingRowCount(state, 'C')).toBe(7)
    expect(pendingRowCount(state, 'B')).toBe(0)
  })

  test('top: when the attacker is the leader, the pick falls to #2 for free', () => {
    const state = state3('top')
    state.debugSetLines('A', 30) // A leads overall
    state.debugSetLines('B', 5)
    state.debugSetLines('C', 10) // #2 overall
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    clock = 1900
    const { resolved } = state.resolveDueAttacks(1900)
    // The attacker is excluded from the candidates, so the top alive non-attacker (C) is the target.
    expect(resolved[0].victimId).toBe('C')
  })

  test('all: every alive opponent gets the full set at lock time', () => {
    const state = state3('all')
    state.debugSetLines('B', 1)
    state.debugSetLines('C', 2)
    state.debugInjectBoard('A', tetrisBoard())
    const v = state.applyLock('A', lock(1, 'I', 7, 16, 1, 4))
    expect(v.accepted).toBe(true)
    if (!v.accepted) return
    expect(v.sentTo.map((s) => s.playerId).sort()).toEqual(['B', 'C'])
    expect(pendingRowCount(state, 'B')).toBe(7)
    expect(pendingRowCount(state, 'C')).toBe(7)
  })

  test('random: the victim is a living opponent and the pick is deterministic across identical matches', () => {
    const pick = (): string => {
      const state = state3('random')
      state.debugSetLines('B', 3)
      state.debugSetLines('C', 4)
      state.debugInjectBoard('A', tetrisBoard())
      expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true)
      clock = 1900
      const { resolved } = state.resolveDueAttacks(1900)
      expect(resolved).toHaveLength(1)
      expect(['B', 'C']).toContain(resolved[0].victimId)
      return resolved[0].victimId
    }
    // The pick hashes the attack identity (no live RNG draw), so two identical matches agree.
    expect(pick()).toBe(pick())
  })

  test('elimination: an out seat receives nothing more, and attacks already flying to it are cancelled', () => {
    const state = state3('all')
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true) // 7 rows each to B and C
    expect(pendingRowCount(state, 'B')).toBe(7)
    expect(pendingRowCount(state, 'C')).toBe(7)

    const { cancelledArrivals } = state.eliminatePlayer('B')
    expect(cancelledArrivals).toHaveLength(1)
    expect(cancelledArrivals[0]).toMatchObject({ victimId: 'B', by: 'eliminated', count: 7 })
    expect(pendingRowCount(state, 'B')).toBe(0)
    expect(state.isEliminated('B')).toBe(true)

    // A fresh attack from A skips the eliminated seat entirely. (Combo 2 makes the second tetris
    // 9 rows, not 7: ceil(7 × 1.25).)
    state.debugInjectBoard('A', tetrisBoard())
    expect(state.applyLock('A', lock(2, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    expect(pendingRowCount(state, 'B')).toBe(0)
    expect(pendingRowCount(state, 'C')).toBe(16)
  })

  test('elimination: the out seat\'s own scheduled attacks never fire', () => {
    const state = state3('top')
    state.debugInjectBoard('B', tetrisBoard())
    expect(state.applyLock('B', lock(1, 'I', 7, 16, 1, 4)).accepted).toBe(true) // B attacks, deferred
    // The seat's in-flight attack dies with the seat — cancelled at elimination, not at fire time.
    const { cancelledAttacks } = state.eliminatePlayer('B')
    expect(cancelledAttacks).toHaveLength(1)
    expect(cancelledAttacks[0].rows).toHaveLength(7)
    clock = 1900
    const { resolved, cancelled } = state.resolveDueAttacks(1900)
    expect(resolved).toHaveLength(0)
    expect(cancelled).toHaveLength(0) // nothing left to fire
  })

  test('an eliminated seat cannot score: applyLock rejects with "player eliminated"', () => {
    const state = state3('top')
    state.eliminatePlayer('A')
    const v = state.applyLock('A', lock(1, 'I', 0, 19, 0, 0))
    expect(v.accepted).toBe(false)
    if (!v.accepted) expect(v.violation).toMatch(/eliminated/)
  })

  test('deferred attacks respect the per-player cap at fire time', () => {
    const state = state3('top')
    state.debugSetLines('B', 100) // B is the leader no matter how the attackers' counts grow
    // Three tetrides from A: combo makes them 7, 9 and 11 rows — 27 requested against a 20-row cap.
    for (let step = 1; step <= 3; step++) {
      state.debugInjectBoard('A', tetrisBoard())
      expect(state.applyLock('A', lock(step, 'I', 7, 16, 1, 4)).accepted).toBe(true)
    }
    clock = 1900
    const { resolved, cancelled } = state.resolveDueAttacks(1900)
    expect(resolved).toHaveLength(3)
    expect(resolvedRows(resolved)).toBe(20) // 7 + 9 + 4: the third shot is clamped to the room left
    expect(pendingRowCount(state, 'B')).toBe(20)
    expect(cancelled).toEqual([expect.objectContaining({ victimId: 'B', by: 'cap', count: 7 })])
  })
})
