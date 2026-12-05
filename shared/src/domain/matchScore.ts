/**
 * Block H (§1 of design.game/05_RATING_ELO_SYSTEM.md): the Match Score constants.
 *
 * MatchScore = ClearScore + PerfectBonus + NullifyScore + SurvivalScore + WinBonus + ElimBonus.
 * The certified parts (clears, perfect clears, nullified rows) are tallied by the server replay
 * (`MatchState`); the verdict parts (survival time, win, caused eliminations) are computed by the
 * room server at the final whistle. These are the numbers of that formula — nothing else lives
 * here. Owner decisions: docs/PLAN_BLOCK_H.md (approved 2026-12-05).
 */

/** Points for one line clear, by the number of lines burned at once (§1.1: 1/2/3/4 lines). */
export const CLEAR_SCORES: readonly number[] = [0, 1, 3, 6, 12]

/** Bonus per Perfect Clear (§1.1: +15, to yourself). */
export const SCORE_PERFECT_CLEAR = 15

/** Points per nullified incoming row — counteract + perfect-clear immunity (§1.1: +2). */
export const SCORE_PER_NULLIFIED_ROW = 2

/** Flat bonus for winning the match (§1.1: +50 to the winner; bo4 — to the series winner, once). */
export const SCORE_WIN = 50

/** Bonus per elimination you caused (§1.1: +20 to the attacker, when you caused the top-out). */
export const SCORE_ELIM = 20