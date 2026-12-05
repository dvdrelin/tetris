// Block E5 — ProfileService: the stateful half of the rating system. These tests drive
// applyMatchResults directly (a temp players.json) and check the approved behaviours: P5 FFA
// S-value interpolation, the ELO-style delta per league, EXP/level/tier updates, unrated seats and
// persistence. The pure formulas themselves live in rating.test.ts.
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ProfileService, PlayerProfileRecord } from '../../src/services/profileService'
import { START_MMR, START_RD, tierForMmr, levelFromExp, expNeeded } from '@neon-tetris/shared'

function tempDb(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'neon-profile-'))
  const path = join(dir, 'players.json')
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function service(): { svc: ProfileService; db: { path: string; cleanup: () => void } } {
  const db = tempDb()
  return { svc: new ProfileService({ dbPath: db.path }), db }
}

describe('block E5: ProfileService.ensureProfile', () => {
  test('a new profile starts at the approved values (MMR 1000, RD 350, level 1)', () => {
    const { svc, db } = service()
    try {
      const p = svc.ensureProfile('pid-a', 'Alice')
      expect(p.mmr).toBe(START_MMR)
      expect(p.rd).toBe(START_RD)
      expect(p.exp).toBe(0)
      expect(p.level).toBe(1)
      expect(p.tier).toBe(tierForMmr(START_MMR).id)
      expect(p.gamesPlayed).toBe(0)
      expect(p.wins).toBe(0)
      expect(svc.getProfile('pid-a')?.name).toBe('Alice')
      expect(svc.getProfile('nobody')).toBeNull()
    } finally {
      db.cleanup()
    }
  })
})

// ===== Block G: lifetime counters and the PC EXP bonus (docs/PLAN_BLOCK_G.md) =====

describe('block G: profile counters and PC EXP', () => {
  function headsUp(svc: ProfileService, extras?: { perfectClears?: number; attacksSent?: number; attacksNullified?: number }) {
    // One rated heads-up match: 'pid-a' wins, 'pid-b' loses.
    return svc.applyMatchResults({
      league: 'heads_up',
      durationMs: 0,
      participants: [
        { playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 5, ...extras },
        { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 2 },
      ],
    })
  }

  test('a fresh profile carries the new counters at zero', () => {
    const { svc, db } = service()
    try {
      const p = svc.ensureProfile('pid-a', 'Alice')
      expect(p.perfectClears).toBe(0)
      expect(p.totalAttacksSent).toBe(0)
      expect(p.totalAttacksNullified).toBe(0)
    } finally {
      db.cleanup()
    }
  })

  test('PCs ride the EXP bonus (+10 each) and accumulate across matches', () => {
    const { svc, db } = service()
    try {
      svc.ensureProfile('pid-a', 'Alice')
      svc.ensureProfile('pid-b', 'Bob')
      const first = headsUp(svc, { perfectClears: 2, attacksSent: 7, attacksNullified: 3 })
      // Placement EXP 100 + 2 PCs × 10 = 120 (duration 0ms → no bonus).
      expect(first.find((u) => u.profileId === 'pid-a')!.expGained).toBe(120)
      let pa = svc.getProfile('pid-a')!
      expect(pa.perfectClears).toBe(2)
      expect(pa.totalAttacksSent).toBe(7)
      expect(pa.totalAttacksNullified).toBe(3)
      // A second match stacks on top of the first; absent stats default to zero, never reset.
      headsUp(svc, { perfectClears: 1 })
      pa = svc.getProfile('pid-a')!
      expect(pa.perfectClears).toBe(3)
      expect(pa.totalAttacksSent).toBe(7)
      expect(pa.exp).toBe(120 + 100 + 10)
    } finally {
      db.cleanup()
    }
  })

  test('garbage stats are floored, never subtract from the lifetime totals', () => {
    const { svc, db } = service()
    try {
      svc.ensureProfile('pid-a', 'Alice')
      svc.ensureProfile('pid-b', 'Bob')
      svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 0, perfectClears: -5, attacksSent: -2, attacksNullified: -1 },
          { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 0 },
        ],
      })
      const pa = svc.getProfile('pid-a')!
      expect(pa.perfectClears).toBe(0)
      expect(pa.totalAttacksSent).toBe(0)
      expect(pa.totalAttacksNullified).toBe(0)
    } finally {
      db.cleanup()
    }
  })

  test('old saves (pre-block-G records) normalise to zero counters and keep accumulating', () => {
    const db = tempDb()
    try {
      // A record written before block G existed: no counter fields at all.
      const old = {
        'pid-legacy': {
          profileId: 'pid-legacy', name: 'Old timer', mmr: 1100, rd: 100, sigma: 0.06,
          peakMmr: 1100, exp: 500, level: 2, tier: tierForMmr(1100).id,
          gamesPlayed: 5, wins: 2, totalLinesCleared: 40, lastMatchAt: null,
        },
      }
      writeFileSync(db.path, JSON.stringify(old))
      const svc = new ProfileService({ dbPath: db.path })
      const legacy = svc.getProfile('pid-legacy')!
      expect(legacy.perfectClears).toBe(0)
      expect(legacy.totalAttacksSent).toBe(0)
      expect(legacy.totalAttacksNullified).toBe(0)
      // The accumulation continues from zero and persists correctly across a reload.
      svc.ensureProfile('pid-a', 'Alice')
      svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-legacy', name: 'Old timer', placement: 2, lines: 0, perfectClears: 1 },
          { playerId: 'p2', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 0 },
        ],
      })
      expect(svc.getProfile('pid-legacy')!.perfectClears).toBe(1)
      const reloaded = new ProfileService({ dbPath: db.path })
      expect(reloaded.getProfile('pid-legacy')!.perfectClears).toBe(1)
      expect(reloaded.getProfile('pid-legacy')!.totalAttacksSent).toBe(0)
    } finally {
      db.cleanup()
    }
  })
})

// Block H (docs/PLAN_BLOCK_H.md): best_score — the highest certified Match Score ever posted.
describe('block H: best_score accumulation', () => {
  test('a fresh profile starts at zero best_score', () => {
    const db = tempDb()
    try {
      const svc = new ProfileService({ dbPath: db.path })
      svc.ensureProfile('pid-a', 'Alice')
      expect(svc.getProfile('pid-a')!.bestScore).toBe(0)
    } finally {
      db.cleanup()
    }
  })

  test('best_score keeps the highest score across matches (a lower one never lowers it)', () => {
    const db = tempDb()
    try {
      const svc = new ProfileService({ dbPath: db.path })
      const match = (scoreA: number, scoreB: number) => svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 0, score: scoreA },
          { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 0, score: scoreB },
        ],
      })
      match(120, 80)
      expect(svc.getProfile('pid-a')!.bestScore).toBe(120)
      expect(svc.getProfile('pid-b')!.bestScore).toBe(80)
      match(60, 150) // Alice scores lower, Bob higher
      expect(svc.getProfile('pid-a')!.bestScore).toBe(120) // stays
      expect(svc.getProfile('pid-b')!.bestScore).toBe(150) // rises
      match(200, 0)
      expect(svc.getProfile('pid-a')!.bestScore).toBe(200)
    } finally {
      db.cleanup()
    }
  })

  test('garbage scores (negative, NaN, missing) floor to zero and never lower the best', () => {
    const db = tempDb()
    try {
      const svc = new ProfileService({ dbPath: db.path })
      svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 0, score: -50 },
          { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 0, score: Number.NaN },
        ],
      })
      expect(svc.getProfile('pid-a')!.bestScore).toBe(0)
      expect(svc.getProfile('pid-b')!.bestScore).toBe(0)
      // A missing score (older caller / unrated path) behaves like zero.
      svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 0 },
        ],
      })
      expect(svc.getProfile('pid-a')!.bestScore).toBe(0)
    } finally {
      db.cleanup()
    }
  })

  test('pre-block-H records normalise to zero best_score and keep accumulating it', () => {
    const db = tempDb()
    try {
      // A record written before block H existed: block G fields present, no bestScore yet.
      const old = {
        'pid-legacy': {
          profileId: 'pid-legacy', name: 'Old timer', mmr: 1100, rd: 100, sigma: 0.06,
          peakMmr: 1100, exp: 500, level: 2, tier: tierForMmr(1100).id,
          gamesPlayed: 5, wins: 2, totalLinesCleared: 40,
          perfectClears: 3, totalAttacksSent: 10, totalAttacksNullified: 4,
          lastMatchAt: null,
        },
      }
      writeFileSync(db.path, JSON.stringify(old))
      const svc = new ProfileService({ dbPath: db.path })
      expect(svc.getProfile('pid-legacy')!.bestScore).toBe(0)
      svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-legacy', name: 'Old timer', placement: 1, lines: 0, score: 90 },
          { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 0 },
        ],
      })
      expect(svc.getProfile('pid-legacy')!.bestScore).toBe(90)
      const reloaded = new ProfileService({ dbPath: db.path })
      expect(reloaded.getProfile('pid-legacy')!.bestScore).toBe(90)
    } finally {
      db.cleanup()
    }
  })
})

// Hygiene (PLAN_BLOCK_H H3 note): lifetime counters must never absorb garbage numbers —
// NaN/Infinity/negative inputs floor to zero and never poison later accumulation.
test('garbage numeric inputs never poison the lifetime counters', () => {
  const db = tempDb()
  try {
    const svc = new ProfileService({ dbPath: db.path })
    svc.applyMatchResults({
      league: 'heads_up',
      durationMs: 0,
      participants: [
        {
          playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1,
          lines: Number.NaN, perfectClears: Number.NaN,
          attacksSent: Number.POSITIVE_INFINITY, attacksNullified: -5, score: Number.NaN,
        },
        { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 0 },
      ],
    })
    const a = svc.getProfile('pid-a')!
    expect(a.totalLinesCleared).toBe(0)
    expect(a.perfectClears).toBe(0)
    expect(a.totalAttacksSent).toBe(0)
    expect(a.totalAttacksNullified).toBe(0)
    expect(a.bestScore).toBe(0)
    expect(Number.isFinite(a.exp)).toBe(true) // the PC EXP bonus can't leak NaN into EXP
    // A later valid match accumulates on top of the clean zeros.
    svc.applyMatchResults({
      league: 'heads_up',
      durationMs: 0,
      participants: [
        { playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 3, perfectClears: 1, attacksSent: 2, score: 120 },
        { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 0 },
      ],
    })
    const a2 = svc.getProfile('pid-a')!
    expect(a2.totalLinesCleared).toBe(3)
    expect(a2.perfectClears).toBe(1)
    expect(a2.totalAttacksSent).toBe(2)
    expect(a2.bestScore).toBe(120)
  } finally {
    db.cleanup()
  }
})

describe('block E5: applyMatchResults — heads-up (classic ELO, K=48)', () => {
  test('equal-MMR 1v1: winner +24, loser -24, rating conserved', () => {
    const { svc, db } = service()
    try {
      svc.ensureProfile('pid-a', 'Alice')
      svc.ensureProfile('pid-b', 'Bob')
      const updates = svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 5 },
          { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 2 },
        ],
      })
      const a = updates.find((u) => u.profileId === 'pid-a')!
      const b = updates.find((u) => u.profileId === 'pid-b')!
      expect(a.mmrDelta).toBeCloseTo(24, 5)
      expect(b.mmrDelta).toBeCloseTo(-24, 5)
      expect(a.newMmr).toBeCloseTo(START_MMR + 24, 5)
      expect(b.newMmr).toBeCloseTo(START_MMR - 24, 5)
      expect(a.mmrDelta + b.mmrDelta).toBeCloseTo(0, 5)
      // EXP by placement: 100 for the win, 60 for the loss (no duration bonus at 0ms).
      expect(a.expGained).toBe(100)
      expect(b.expGained).toBe(60)
      // Stats advance.
      const pa = svc.getProfile('pid-a')!
      expect(pa.gamesPlayed).toBe(1)
      expect(pa.wins).toBe(1)
      expect(pa.totalLinesCleared).toBe(5)
      expect(pa.lastMatchAt).toBeTruthy()
    } finally {
      db.cleanup()
    }
  })

  test('a stronger player gains less than an underdog wins big', () => {
    const { svc, db } = service()
    try {
      svc.ensureProfile('pid-strong', 'Strong')
      svc.ensureProfile('pid-weak', 'Weak')
      // Push Strong up so the underdog upset pays more.
      svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-strong', name: 'Strong', placement: 1, lines: 0 },
          { playerId: 'p2', profileId: 'pid-weak', name: 'Weak', placement: 2, lines: 0 },
        ],
      })
      const strongMmr = svc.getProfile('pid-strong')!.mmr
      const upset = svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-weak', name: 'Weak', placement: 1, lines: 0 },
          { playerId: 'p2', profileId: 'pid-strong', name: 'Strong', placement: 2, lines: 0 },
        ],
      })
      const weakDelta = upset.find((u) => u.profileId === 'pid-weak')!.mmrDelta
      // Weak beat a higher-rated Strong: the gain exceeds the even-MMR +24 baseline.
      expect(strongMmr).toBeGreaterThan(START_MMR)
      expect(weakDelta).toBeGreaterThan(24)
    } finally {
      db.cleanup()
    }
  })
})

describe('block E5: applyMatchResults — FFA / bo4 (P5 interpolation, K=32/24)', () => {
  test('a 4-player shortlist conserves the rating and ranks the deltas by placement', () => {
    const { svc, db } = service()
    try {
      for (const id of ['a', 'b', 'c', 'd']) svc.ensureProfile(`pid-${id}`, id.toUpperCase())
      const updates = svc.applyMatchResults({
        league: 'shortlist',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-a', name: 'A', placement: 1, lines: 10 },
          { playerId: 'p2', profileId: 'pid-b', name: 'B', placement: 2, lines: 8 },
          { playerId: 'p3', profileId: 'pid-c', name: 'C', placement: 3, lines: 4 },
          { playerId: 'p4', profileId: 'pid-d', name: 'D', placement: 4, lines: 1 },
        ],
      })
      const byId = new Map(updates.map((u) => [u.profileId, u]))
      // P5 S-values at equal MMR: 1.0 / 0.666 / 0.333 / 0.0, Expected 0.5, K=32.
      expect(byId.get('pid-a')!.mmrDelta).toBeCloseTo(16, 3)
      expect(byId.get('pid-b')!.mmrDelta).toBeCloseTo(32 * (2 / 3 - 0.5), 3)
      expect(byId.get('pid-c')!.mmrDelta).toBeCloseTo(32 * (1 / 3 - 0.5), 3)
      expect(byId.get('pid-d')!.mmrDelta).toBeCloseTo(-16, 3)
      let sum = 0
      for (const u of updates) sum += u.mmrDelta
      expect(sum).toBeCloseTo(0, 5)
      // Deltas are ordered by placement (winner up, last down).
      expect(byId.get('pid-a')!.mmrDelta).toBeGreaterThan(byId.get('pid-b')!.mmrDelta)
      expect(byId.get('pid-b')!.mmrDelta).toBeGreaterThan(byId.get('pid-c')!.mmrDelta)
      expect(byId.get('pid-c')!.mmrDelta).toBeGreaterThan(byId.get('pid-d')!.mmrDelta)
    } finally {
      db.cleanup()
    }
  })

  test('bo4 uses K=24 and the series placement', () => {
    const { svc, db } = service()
    try {
      for (const id of ['a', 'b']) svc.ensureProfile(`pid-${id}`, id.toUpperCase())
      const updates = svc.applyMatchResults({
        league: 'bo4',
        durationMs: 300_000, // a series is always > 2 min → +5 duration bonus
        participants: [
          { playerId: 'p1', profileId: 'pid-a', name: 'A', placement: 1, lines: 40 },
          { playerId: 'p2', profileId: 'pid-b', name: 'B', placement: 2, lines: 25 },
        ],
      })
      const a = updates.find((u) => u.profileId === 'pid-a')!
      // 2-player field at equal MMR: S=1/0, Expected 0.5, K=24 → ±12.
      expect(a.mmrDelta).toBeCloseTo(12, 5)
      expect(a.expGained).toBe(100 + 5) // placement 100 + duration bonus
    } finally {
      db.cleanup()
    }
  })

  test('seats without a profileId are not rated', () => {
    const { svc, db } = service()
    try {
      const updates = svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', name: 'Anon', placement: 1, lines: 3 },
          { playerId: 'p2', name: 'AlsoAnon', placement: 2, lines: 1 },
        ],
      })
      expect(updates).toHaveLength(0)
    } finally {
      db.cleanup()
    }
  })
})

describe('block E5: applyMatchResults — EXP, level, tier and persistence', () => {
  test('EXP accumulates and the level crosses expNeeded(1) after two wins', () => {
    const { svc, db } = service()
    try {
      svc.ensureProfile('pid-a', 'Alice')
      svc.ensureProfile('pid-b', 'Bob')
      const play = () =>
        svc.applyMatchResults({
          league: 'heads_up',
          durationMs: 0,
          participants: [
            { playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 0 },
            { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 0 },
          ],
        })
      play()
      expect(svc.getProfile('pid-a')!.exp).toBe(100)
      expect(svc.getProfile('pid-a')!.level).toBe(1) // 100 < expNeeded(1)=115
      play()
      const a = svc.getProfile('pid-a')!
      expect(a.exp).toBe(200)
      expect(a.level).toBe(2) // 200 ≥ 115 → level 2, banking 85 toward level 3
      expect(a.level).toBe(levelFromExp(a.exp).level)
      expect(a.wins).toBe(2)
      expect(a.gamesPlayed).toBe(2)
    } finally {
      db.cleanup()
    }
  })

  test('the tier snapshot follows the MMR across a threshold', () => {
    const { svc, db } = service()
    try {
      svc.ensureProfile('pid-a', 'Alice')
      svc.ensureProfile('pid-b', 'Bob')
      expect(svc.getProfile('pid-a')!.tier).toBe('silver_1') // start MMR 1000
      // Repeated wins push MMR up. ELO gains shrink as Alice outruns Bob (Expected → 1), so loop
      // until the 1300 Silver II line is actually crossed rather than guessing a fixed count.
      let guard = 0
      while (svc.getProfile('pid-a')!.mmr <= 1300 && guard < 500) {
        svc.applyMatchResults({
          league: 'heads_up',
          durationMs: 0,
          participants: [
            { playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 0 },
            { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 0 },
          ],
        })
        guard++
      }
      const a = svc.getProfile('pid-a')!
      expect(a.mmr).toBeGreaterThan(1300)
      expect(a.tier).toBe(tierForMmr(a.mmr).id) // the snapshot tracks the MMR
      expect(a.tier).not.toBe('silver_1')
      expect(a.peakMmr).toBeGreaterThanOrEqual(a.mmr)
    } finally {
      db.cleanup()
    }
  })

  test('profiles persist to players.json and reload in a fresh service', () => {
    const db = tempDb()
    try {
      const svc = new ProfileService({ dbPath: db.path })
      svc.ensureProfile('pid-a', 'Alice')
      svc.ensureProfile('pid-b', 'Bob')
      svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-a', name: 'Alice', placement: 1, lines: 7 },
          { playerId: 'p2', profileId: 'pid-b', name: 'Bob', placement: 2, lines: 3 },
        ],
      })
      expect(existsSync(db.path)).toBe(true)
      const onDisk = JSON.parse(readFileSync(db.path, 'utf-8'))
      expect(onDisk['pid-a'].mmr).toBeCloseTo(START_MMR + 24, 5)
      expect(onDisk['pid-a'].gamesPlayed).toBe(1)

      // A brand-new service over the same file sees the persisted record.
      const reloaded = new ProfileService({ dbPath: db.path })
      expect(reloaded.getProfile('pid-a')?.mmr).toBeCloseTo(START_MMR + 24, 5)
      expect(reloaded.getProfile('pid-a')?.totalLinesCleared).toBe(7)
    } finally {
      db.cleanup()
    }
  })

  test('getTopPlayers sorts by MMR descending', () => {
    const { svc, db } = service()
    try {
      svc.ensureProfile('pid-lo', 'Lo')
      svc.ensureProfile('pid-hi', 'Hi')
      svc.ensureProfile('pid-mid', 'Mid')
      svc.applyMatchResults({
        league: 'heads_up',
        durationMs: 0,
        participants: [
          { playerId: 'p1', profileId: 'pid-hi', name: 'Hi', placement: 1, lines: 0 },
          { playerId: 'p2', profileId: 'pid-lo', name: 'Lo', placement: 2, lines: 0 },
        ],
      })
      const top = svc.getTopPlayers(10)
      expect(top[0].profileId).toBe('pid-hi')
      expect(top.length).toBe(3)
    } finally {
      db.cleanup()
    }
  })
})