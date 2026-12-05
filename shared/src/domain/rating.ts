// Block E5 — rating system (design.game/05_RATING_ELO_SYSTEM.md + the P5/P8 fixes).
// Pure functions only: no I/O, no state. The backend ProfileService persists the results and the
// frontend renders them. Two approved fixes are baked in:
//   P5 — FFA S-values interpolate linearly across the whole field (not 1 / 0.5 / 0 / 0), so a
//        player who fights to 3rd is rated above one who misdrops in the first seconds.
//   P8 — start MMR 1000 with the thresholds shifted down, so the Bronze path is actually visible
//        (a new player begins in Bronze II, not mid-Silver).
// The model itself is the doc's *simplified* Glicko-2 (approved): an ELO-style delta
// K×(S − Expected) with Expected taken from MMR only; RD/sigma are tracked and evolved per §3.5
// but do not feed Expected.

export type TierId =
  | 'bronze_1'
  | 'bronze_2'
  | 'silver_1'
  | 'silver_2'
  | 'gold_1'
  | 'gold_2'
  | 'platinum'
  | 'elite'
  | 'neon'

export interface TierDef {
  id: TierId
  /** Russian display name for the UI. */
  name: string
  icon: string
  /** Inclusive lower MMR bound. */
  min: number
  /** Exclusive upper MMR bound (Infinity for the top tier). */
  max: number
}

// P8 variant A thresholds (06_DEEP_DIVE §P8). Note: P8's prose claims "новичок 1000 → Bronze II",
// but its own table caps Bronze II at 999 and starts Silver I at 1000 — the table is authoritative
// (approved), so a new player begins at the bottom of Silver I and Bronze (0–999) is the reachable
// tier below it.
export const TIERS: TierDef[] = [
  { id: 'bronze_1', name: 'Бронза I', icon: '🥉', min: 0, max: 800 },
  { id: 'bronze_2', name: 'Бронза II', icon: '🥉', min: 800, max: 1000 },
  { id: 'silver_1', name: 'Silver I', icon: '🥈', min: 1000, max: 1300 },
  { id: 'silver_2', name: 'Silver II', icon: '🥈', min: 1300, max: 1600 },
  { id: 'gold_1', name: 'Gold I', icon: '🥇', min: 1600, max: 1900 },
  { id: 'gold_2', name: 'Gold II', icon: '🥇', min: 1900, max: 2200 },
  { id: 'platinum', name: 'Platinum', icon: '💠', min: 2200, max: 2500 },
  { id: 'elite', name: 'Elite', icon: '👑', min: 2500, max: 3000 },
  { id: 'neon', name: 'Неон', icon: '💠', min: 3000, max: Infinity },
]

export function tierForMmr(mmr: number): TierDef {
  const v = Math.max(0, mmr)
  for (const t of TIERS) {
    if (v >= t.min && v < t.max) return t
  }
  return TIERS[TIERS.length - 1]
}

// Starting values (doc §3.2; the MMR is P8's 1000, not the doc's 1500).
export const START_MMR = 1000
/** Glicko-2 "preliminary" rating deviation for a brand-new player. */
export const START_RD = 350
/** Volatility — constant in the simplified model (the doc gives no σ-update rule). */
export const START_SIGMA = 0.06
export const RD_FLOOR = 30
export const RD_CEIL = 350

// K per league (doc §3.6). BO4 rates the *whole series* (approved decision): a series is one
// stable signal, and per-round updates would thrash the rating inside a series. The doc's table
// said "24 per round"; the approved behaviour is one K=24 update per series.
export const K_HEADS_UP = 48
export const K_FFA = 32
export const K_BO4 = 24

export type RatingLeague = 'heads_up' | 'shortlist' | 'bo4'

export function kFactorFor(league: RatingLeague): number {
  if (league === 'heads_up') return K_HEADS_UP
  if (league === 'bo4') return K_BO4
  return K_FFA
}

/**
 * P5: FFA S-value — linear interpolation across the field. `place` runs 1..total (1 = winner).
 * 4 players → 1.0 / 0.666 / 0.333 / 0.0; 3 → 1.0 / 0.5 / 0.0; 2 degenerates to classic ELO.
 */
export function ffaSValue(place: number, total: number): number {
  if (total <= 1) return 1
  if (place <= 1) return 1
  if (place >= total) return 0
  return (total - place) / (total - 1)
}

/** Heads-up S-value: winner 1.0, loser 0.0. */
export function headsUpSValue(won: boolean): number {
  return won ? 1 : 0
}

/**
 * P5 early-exit penalty: a disconnect/AFK halves the S the player honestly earned, floored at
 * -0.2 (an anti-spike so a walk-out can't crater a rating on its own).
 */
export function applyEliminationPenalty(s: number, disconnected: boolean): number {
  if (!disconnected) return s
  return Math.max(-0.2, s * 0.5)
}

/** Classic ELO expected score: P(a beats b). */
export function expectedScore(mmrA: number, mmrB: number): number {
  return 1 / (1 + Math.pow(10, (mmrB - mmrA) / 400))
}

/**
 * FFA expected score for one seat: the mean pairwise expectation against every opponent — the
 * doc's single-opponent formula generalised to a field. With equal starting MMRs the field's
 * deltas sum to zero (Σ S = n/2 = Σ Expected), so the rating stays conserved at the start.
 */
export function ffaExpectedScore(mmr: number, opponentMmrs: number[]): number {
  if (opponentMmrs.length === 0) return 0.5
  let sum = 0
  for (const opp of opponentMmrs) sum += expectedScore(mmr, opp)
  return sum / opponentMmrs.length
}

/** MMR delta: K × (S − Expected), clamped to ±K (doc §3.6 "max change per match"). */
export function mmrDelta(k: number, s: number, expected: number): number {
  const delta = k * (s - expected)
  return Math.max(-k, Math.min(k, delta))
}

/**
 * Simplified RD evolution (doc §3.5): time away widens RD′ = √(RD² + σ²·t), then the match pulls
 * it back toward the d = 350 ceiling. RD is tracked for display/matchmaking-readiness but (in the
 * simplified model) never feeds Expected.
 */
export function evolveRd(rd: number, sigma: number, daysSinceLast: number): number {
  const t = Math.max(0, daysSinceLast)
  const widened = Math.sqrt(rd * rd + sigma * sigma * t)
  const d = RD_CEIL
  const narrowed = 1 / Math.sqrt(1 / (widened * widened) + 1 / (d * d))
  return Math.max(RD_FLOOR, Math.min(RD_CEIL, narrowed))
}

// ----- EXP / levels (doc §2) -----

/** EXP by final placement (doc §2.1); 4th-and-worse all take the last slot. */
export const EXP_BY_PLACEMENT = [100, 60, 30, 10]

export function expForPlacement(placement: number): number {
  const idx = Math.max(1, Math.min(Math.floor(placement), EXP_BY_PLACEMENT.length)) - 1
  return EXP_BY_PLACEMENT[idx]
}

/** Duration bonus: +5 when the match ran longer than 2 minutes (doc §2.1). */
/** Block G (doc §2.1): +10 EXP per perfect clear — the skill bonus on top of placement EXP. */
export const EXP_PER_PERFECT_CLEAR = 10

export function durationBonus(durationMs: number): number {
  return durationMs > 120_000 ? 5 : 0
}

/**
 * Incremental EXP to advance *from* level n *to* level n+1 (doc §2.2 growth curve). Note: the
 * doc's illustrative table (0/100/300/600/1000) does not match this formula; the formula is the
 * approved spec, read as the per-level requirement with level 1 starting at 0.
 */
export function expNeeded(n: number): number {
  return Math.round(100 * n * (1 + 0.15 * n))
}

export interface LevelProgress {
  level: number
  /** EXP banked inside the current level (toward the next). */
  intoLevel: number
  /** EXP required to clear the current level. */
  neededForNext: number
}

/** Level from total EXP: level 1 starts at 0; reaching level n+1 costs expNeeded(n) more. */
export function levelFromExp(totalExp: number): LevelProgress {
  let level = 1
  let remaining = Math.max(0, Math.floor(totalExp))
  let need = expNeeded(level)
  while (remaining >= need) {
    remaining -= need
    level += 1
    need = expNeeded(level)
  }
  return { level, intoLevel: remaining, neededForNext: need }
}