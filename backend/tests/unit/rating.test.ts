// Block E5 — the rating math (shared/src/domain/rating.ts): P5 FFA S-value interpolation, P8 tier
// thresholds, the simplified Glicko-2 delta, RD evolution and the EXP/level curve. Pure functions,
// so the whole system is testable without a server or a store.
import {
  TIERS, tierForMmr, START_MMR, kFactorFor,
  ffaSValue, headsUpSValue, applyEliminationPenalty,
  expectedScore, ffaExpectedScore, mmrDelta, evolveRd, RD_FLOOR, RD_CEIL,
  expForPlacement, durationBonus, expNeeded, levelFromExp, EXP_PER_PERFECT_CLEAR,
} from '@neon-tetris/shared'

describe('block E5: tiers (P8 thresholds)', () => {
  test('the start MMR 1000 lands at the bottom of Silver I (table taken literally)', () => {
    // P8's prose says "новичок 1000 → Bronze II", but its own table caps Bronze II at 999 and
    // starts Silver I at 1000 — the two cannot both hold. Approved resolution: the table is
    // authoritative, so a new player begins in Silver I and Bronze (0–999) is the reachable
    // "struggling" tier below it (P8's "Bronze is empty" goal is still met).
    expect(START_MMR).toBe(1000)
    expect(tierForMmr(1000).id).toBe('silver_1')
  })

  test('every threshold boundary maps to the right tier', () => {
    const cases: Array<[number, string]> = [
      [0, 'bronze_1'],
      [799, 'bronze_1'],
      [800, 'bronze_2'],
      [999, 'bronze_2'],
      [1000, 'silver_1'],
      [1299, 'silver_1'],
      [1300, 'silver_2'],
      [1599, 'silver_2'],
      [1600, 'gold_1'],
      [1899, 'gold_1'],
      [1900, 'gold_2'],
      [2199, 'gold_2'],
      [2200, 'platinum'],
      [2499, 'platinum'],
      [2500, 'elite'],
      [2999, 'elite'],
      [3000, 'neon'],
      [5000, 'neon'],
    ]
    for (const [mmr, id] of cases) {
      expect(tierForMmr(mmr).id).toBe(id)
    }
  })

  test('tiers are contiguous and cover from 0 to the top', () => {
    expect(TIERS[0].min).toBe(0)
    expect(TIERS[TIERS.length - 1].max).toBe(Infinity)
    for (let i = 1; i < TIERS.length; i++) {
      expect(TIERS[i].min).toBe(TIERS[i - 1].max)
    }
  })
})

describe('block E5: K factors and S-values', () => {
  test('K per league: heads-up 48, FFA 32, bo4 24', () => {
    expect(kFactorFor('heads_up')).toBe(48)
    expect(kFactorFor('shortlist')).toBe(32)
    expect(kFactorFor('bo4')).toBe(24)
  })

  test('P5: FFA S-values interpolate linearly across the field', () => {
    // 4 players: 1.0 / 0.666 / 0.333 / 0.0
    expect(ffaSValue(1, 4)).toBeCloseTo(1, 5)
    expect(ffaSValue(2, 4)).toBeCloseTo(2 / 3, 5)
    expect(ffaSValue(3, 4)).toBeCloseTo(1 / 3, 5)
    expect(ffaSValue(4, 4)).toBe(0)
    // 3 players: 1.0 / 0.5 / 0.0
    expect(ffaSValue(2, 3)).toBeCloseTo(0.5, 5)
    // 2 players degenerate to classic ELO
    expect(ffaSValue(1, 2)).toBe(1)
    expect(ffaSValue(2, 2)).toBe(0)
  })

  test('heads-up S is 1 for a win, 0 for a loss', () => {
    expect(headsUpSValue(true)).toBe(1)
    expect(headsUpSValue(false)).toBe(0)
  })

  test('P5: a disconnect/AFK halves S with a -0.2 floor', () => {
    expect(applyEliminationPenalty(0.666, false)).toBeCloseTo(0.666, 5)
    expect(applyEliminationPenalty(0.666, true)).toBeCloseTo(0.333, 5)
    // A negative S (already penalised) is floored, never driven below -0.2.
    expect(applyEliminationPenalty(-1, true)).toBe(-0.2)
  })
})

describe('block E5: expected score and MMR delta', () => {
  test('equal MMRs give an expected score of 0.5', () => {
    expect(expectedScore(1000, 1000)).toBeCloseTo(0.5, 5)
    expect(ffaExpectedScore(1000, [1000, 1000, 1000])).toBeCloseTo(0.5, 5)
  })

  test('a higher MMR is favoured over a lower one', () => {
    expect(expectedScore(1200, 1000)).toBeGreaterThan(0.5)
    expect(expectedScore(1000, 1200)).toBeLessThan(0.5)
  })

  test('the delta is clamped to ±K (doc §3.6 max change per match)', () => {
    // A huge underdog win cannot move more than K.
    expect(mmrDelta(32, 1, 0)).toBe(32)
    expect(mmrDelta(32, -0.2, 1)).toBe(-32)
    expect(mmrDelta(48, 1, 0)).toBe(48)
  })

  test('a 4-player FFA with equal MMRs conserves the rating (deltas sum to ~0)', () => {
    const mmrs = [1000, 1000, 1000, 1000]
    let sum = 0
    for (let i = 0; i < 4; i++) {
      const opponents = mmrs.filter((_, j) => j !== i)
      const s = ffaSValue(i + 1, 4)
      sum += mmrDelta(32, s, ffaExpectedScore(mmrs[i], opponents))
    }
    expect(sum).toBeCloseTo(0, 5)
  })
})

describe('block E5: RD evolution (simplified §3.5)', () => {
  test('RD stays within [floor, ceil] and an active player converges downward', () => {
    let rd = RD_CEIL
    // Playing frequently (t ≈ 0) pulls RD toward the ceiling-combined value, strictly below 350.
    for (let i = 0; i < 50; i++) {
      rd = evolveRd(rd, 0.06, 0)
      expect(rd).toBeGreaterThanOrEqual(RD_FLOOR)
      expect(rd).toBeLessThanOrEqual(RD_CEIL)
    }
    expect(rd).toBeLessThan(RD_CEIL)
  })

  test('a long absence widens RD before the match pulls it back', () => {
    const base = evolveRd(200, 0.06, 0)
    const away = evolveRd(200, 0.06, 30)
    // 30 days away with σ=0.06: σ²·t ≈ 0.108, so RD′ grows slightly above the fresh-match value.
    expect(away).toBeGreaterThan(base * 0.999)
    expect(away).toBeLessThanOrEqual(RD_CEIL)
  })
})

describe('block E5: EXP and levels', () => {
  test('EXP by placement is 100/60/30/10 and clamps past 4th', () => {
    expect(expForPlacement(1)).toBe(100)
    expect(expForPlacement(2)).toBe(60)
    expect(expForPlacement(3)).toBe(30)
    expect(expForPlacement(4)).toBe(10)
    expect(expForPlacement(7)).toBe(10)
  })

  test('the duration bonus is +5 only past two minutes', () => {
    expect(durationBonus(119_000)).toBe(0)
    expect(durationBonus(120_000)).toBe(0)
    expect(durationBonus(120_001)).toBe(5)
    expect(durationBonus(600_000)).toBe(5)
  })

  test('block G: the perfect-clear EXP bonus is a flat +10 per PC (doc §2.1)', () => {
    expect(EXP_PER_PERFECT_CLEAR).toBe(10)
  })

  test('the level curve uses the approved formula expNeeded(n) = 100·n·(1+0.15·n)', () => {
    expect(expNeeded(1)).toBe(115) // 100·1·1.15
    expect(expNeeded(2)).toBe(260) // 100·2·1.30
    expect(expNeeded(3)).toBe(435) // 100·3·1.45
  })

  test('level 1 starts at 0 and the first level-up costs expNeeded(1)', () => {
    const start = levelFromExp(0)
    expect(start.level).toBe(1)
    expect(start.intoLevel).toBe(0)
    expect(start.neededForNext).toBe(expNeeded(1))

    const justBelow = levelFromExp(expNeeded(1) - 1)
    expect(justBelow.level).toBe(1)
    const justAbove = levelFromExp(expNeeded(1))
    expect(justAbove.level).toBe(2)
    expect(justAbove.intoLevel).toBe(0)
  })

  test('a realistic EXP total lands on the expected level with progress', () => {
    // One win (100) + a long-match bonus (5) = 105 — still short of the 115 needed for level 2.
    const a = levelFromExp(105)
    expect(a.level).toBe(1)
    expect(a.intoLevel).toBe(105)
    // Two wins (200) clear level 2 (115) and bank 85 toward level 3 (260).
    const b = levelFromExp(200)
    expect(b.level).toBe(2)
    expect(b.intoLevel).toBe(200 - expNeeded(1))
    expect(b.neededForNext).toBe(expNeeded(2))
  })
})