// Block E5 — ProfileService: the stateful half of the rating system. These tests drive
// applyMatchResults directly (a temp players.json) and check the approved behaviours: P5 FFA
// S-value interpolation, the ELO-style delta per league, EXP/level/tier updates, unrated seats and
// persistence. The pure formulas themselves live in rating.test.ts.
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs'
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