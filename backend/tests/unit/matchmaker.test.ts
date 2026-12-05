// Block F — Matchmaker: the queue core of the matchmaking (05_RATING_ELO_SYSTEM.md §4). The tests
// drive `tick()` by hand on an injected clock (no real timers, except the one interval test): the
// admission tiers (§4.1), the pair/group sizes per league (§4.3 + owner decisions), the queue
// isolation, and the leave/requeue/status bookkeeping F2 builds the room handover on.
// Ratings live in a real ProfileService on a temp players.json — the same store the F2 integration
// will read MMR/RD from.
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Matchmaker, MatchProposal, QueueTicket } from '../../src/services/matchmaker'
import { ProfileService } from '../../src/services/profileService'
import { MP_CONFIG } from '../../src/config/mpConfig'
import { START_MMR, START_RD } from '@neon-tetris/shared'

let clock = 0
const now = () => clock

function setup(): { mm: Matchmaker; profiles: ProfileService; proposals: MatchProposal[]; cleanup: () => void } {
  clock = 1_000_000
  const dir = mkdtempSync(join(tmpdir(), 'neon-mm-'))
  const profiles = new ProfileService({ dbPath: join(dir, 'players.json') })
  const proposals: MatchProposal[] = []
  const mm = new Matchmaker({ now, profileService: profiles, onMatchFound: (p) => proposals.push(p) })
  return { mm, profiles, proposals, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Join and unwrap the ticket (a failed join in a test is a bug, not an expectation). */
function joinOk(mm: Matchmaker, profileId: string, opts: { league?: string; targeting?: string } = {}): QueueTicket {
  const r = mm.join({ profileId, name: `P-${profileId}`, ...opts })
  if (!r.ok) throw new Error(`join(${profileId}) failed: ${r.error}`)
  return r.ticket
}

/** Set a profile's rating directly (the record is the store's own object). */
function setRating(profiles: ProfileService, profileId: string, mmr: number, rd = START_RD): void {
  const prof = profiles.ensureProfile(profileId, `P-${profileId}`)
  prof.mmr = mmr
  prof.rd = rd
}

describe('block F: Matchmaker.join', () => {
  test('a new profile is enqueued at the starting rating (ensureProfile on first sight)', () => {
    const { mm, profiles, cleanup } = setup()
    try {
      const t = joinOk(mm, 'pid-a')
      expect(t.mmr).toBe(START_MMR)
      expect(t.rd).toBe(START_RD)
      expect(t.league).toBe('heads_up')
      expect(t.targeting).toBeNull()
      expect(t.joinedAt).toBe(clock)
      expect(profiles.getProfile('pid-a')).not.toBeNull()
      expect(mm.queueSize('heads_up')).toBe(1)
      expect(mm.queuedCount).toBe(1)
    } finally {
      cleanup()
    }
  })

  test('the rating is read from the profile store, never from the wire', () => {
    const { mm, profiles, cleanup } = setup()
    try {
      setRating(profiles, 'pid-a', 1480, 60)
      const t = joinOk(mm, 'pid-a')
      expect(t.mmr).toBe(1480)
      expect(t.rd).toBe(60)
    } finally {
      cleanup()
    }
  })

  test('a missing profileId, an unknown league and an unknown targeting are refused', () => {
    const { mm, cleanup } = setup()
    try {
      expect(mm.join({ profileId: '  ', league: 'heads_up' })).toEqual({ ok: false, error: 'missing_profile' })
      expect(mm.join({})).toEqual({ ok: false, error: 'missing_profile' })
      expect(mm.join({ profileId: 'pid-a', league: 'random' })).toEqual({ ok: false, error: 'invalid_league' })
      expect(mm.join({ profileId: 'pid-a', targeting: 'sideways' })).toEqual({ ok: false, error: 'invalid_targeting' })
      expect(mm.queuedCount).toBe(0)
    } finally {
      cleanup()
    }
  })

  test('a second join of the same profile is refused (already_queued)', () => {
    const { mm, cleanup } = setup()
    try {
      joinOk(mm, 'pid-a')
      expect(mm.join({ profileId: 'pid-a' })).toEqual({ ok: false, error: 'already_queued' })
      expect(mm.queuedCount).toBe(1)
    } finally {
      cleanup()
    }
  })

  test('without a profile store the queue refuses to admit (a rating is mandatory)', () => {
    const bare = new Matchmaker({ now })
    expect(bare.join({ profileId: 'pid-a' })).toEqual({ ok: false, error: 'no_profile_store' })
  })
})

describe('block F: pairs (heads_up / bo4), §4.1 admission tiers', () => {
  test('two close-MMR players match on the first tick; the seats are oldest-first', () => {
    const { mm, cleanup } = setup()
    try {
      joinOk(mm, 'pid-a')
      clock += 1_000
      joinOk(mm, 'pid-b')
      const proposals = mm.tick()
      expect(proposals).toHaveLength(1)
      const p = proposals[0]
      expect(p.league).toBe('heads_up')
      expect(p.tickets.map((t) => t.profileId)).toEqual(['pid-a', 'pid-b'])
      expect(p.confirmSec).toBe(MP_CONFIG.matchConfirmSec)
      expect(p.matchId).toMatch(/[0-9a-f-]{36}/)
      expect(p.formedAt).toBe(clock)
      // Matched tickets leave the queue — F2 requeues or drops them on the confirm outcome.
      expect(mm.queueSize('heads_up')).toBe(0)
    } finally {
      cleanup()
    }
  })

  test('a pair outside the base tolerance keeps waiting until the rating gap closes', () => {
    const { mm, profiles, cleanup } = setup()
    try {
      // RD 350/350 → base threshold 200 + 350 = 375; Δ=400 is out.
      setRating(profiles, 'pid-a', START_MMR)
      setRating(profiles, 'pid-b', START_MMR + 400)
      joinOk(mm, 'pid-a')
      joinOk(mm, 'pid-b')
      expect(mm.tick()).toHaveLength(0)
      expect(mm.queueSize('heads_up')).toBe(2)
      // leave → closer rating → rejoin: now Δ=300 < 375.
      expect(mm.leave('pid-b')).toBe(true)
      setRating(profiles, 'pid-b', START_MMR + 300)
      joinOk(mm, 'pid-b')
      expect(mm.tick()).toHaveLength(1)
    } finally {
      cleanup()
    }
  })

  test('the base tolerance boundary is strict (Δ < threshold)', () => {
    const { mm, profiles, cleanup } = setup()
    try {
      setRating(profiles, 'pid-a', START_MMR)
      setRating(profiles, 'pid-b', START_MMR + 374) // Δ=374 < 375 → match
      setRating(profiles, 'pid-c', START_MMR)
      setRating(profiles, 'pid-d', START_MMR + 375) // Δ=375, not < 375 → keep waiting
      joinOk(mm, 'pid-a'); joinOk(mm, 'pid-b'); joinOk(mm, 'pid-c'); joinOk(mm, 'pid-d')
      const proposals = mm.tick()
      expect(proposals).toHaveLength(1)
      expect(proposals[0].tickets.map((t) => t.profileId)).toEqual(['pid-a', 'pid-b'])
      expect(mm.queueSize('heads_up')).toBe(2) // c and d still waiting
    } finally {
      cleanup()
    }
  })

  test('after 30 s the tolerance widens to 400 + (RD_A+RD_B) × 0.5', () => {
    const { mm, profiles, cleanup } = setup()
    try {
      // Δ=700: out at base (375), in at wide (400 + 700 × 0.5 = 750).
      setRating(profiles, 'pid-a', START_MMR)
      setRating(profiles, 'pid-b', START_MMR + 700)
      joinOk(mm, 'pid-a'); joinOk(mm, 'pid-b')
      clock += 30_000 // exactly 30 s is NOT > 30 s: still the base tier
      expect(mm.tick()).toHaveLength(0)
      clock += 1
      expect(mm.tick()).toHaveLength(1)
    } finally {
      cleanup()
    }
  })

  test('after 60 s the restriction is lifted entirely (match with anyone)', () => {
    const { mm, profiles, cleanup } = setup()
    try {
      setRating(profiles, 'pid-a', START_MMR)
      setRating(profiles, 'pid-b', 5_000) // Δ=4000: out even at the wide tier
      joinOk(mm, 'pid-a'); joinOk(mm, 'pid-b')
      clock += 60_000 // exactly 60 s is NOT > 60 s: the wide tier still applies
      expect(mm.tick()).toHaveLength(0)
      clock += 1
      expect(mm.tick()).toHaveLength(1)
    } finally {
      cleanup()
    }
  })

  test('bo4 matches in pairs and never mixes with the heads_up queue (§4.3)', () => {
    const { mm, cleanup } = setup()
    try {
      joinOk(mm, 'pid-a', { league: 'heads_up' })
      joinOk(mm, 'pid-b', { league: 'bo4' })
      expect(mm.tick()).toHaveLength(0) // different queues: no cross-league match
      joinOk(mm, 'pid-c', { league: 'bo4' })
      const proposals = mm.tick()
      expect(proposals).toHaveLength(1)
      expect(proposals[0].league).toBe('bo4')
      expect(proposals[0].tickets.map((t) => t.profileId)).toEqual(['pid-b', 'pid-c'])
      expect(mm.queueSize('heads_up')).toBe(1)
      expect(mm.queueSize('bo4')).toBe(0)
    } finally {
      cleanup()
    }
  })
})

describe('block F: shortlist — groups of 4 (owner decision)', () => {
  test('four close shortlist players match as one group, oldest first', () => {
    const { mm, cleanup } = setup()
    try {
      for (const [i, id] of ['pid-a', 'pid-b', 'pid-c', 'pid-d'].entries()) {
        clock += i * 100
        joinOk(mm, id, { league: 'shortlist' })
      }
      const proposals = mm.tick()
      expect(proposals).toHaveLength(1)
      expect(proposals[0].league).toBe('shortlist')
      expect(proposals[0].tickets.map((t) => t.profileId)).toEqual(['pid-a', 'pid-b', 'pid-c', 'pid-d'])
      expect(mm.queueSize('shortlist')).toBe(0)
    } finally {
      cleanup()
    }
  })

  test('three players keep waiting for the fourth', () => {
    const { mm, cleanup } = setup()
    try {
      joinOk(mm, 'pid-a', { league: 'shortlist' })
      joinOk(mm, 'pid-b', { league: 'shortlist' })
      joinOk(mm, 'pid-c', { league: 'shortlist' })
      expect(mm.tick()).toHaveLength(0)
      expect(mm.queueSize('shortlist')).toBe(3)
    } finally {
      cleanup()
    }
  })

  test('a fourth outside the tolerance blocks the group (base and wide tiers alike)', () => {
    const { mm, profiles, cleanup } = setup()
    try {
      setRating(profiles, 'pid-d', 2_000) // Δ=1000: out at base (375) and at wide (750)
      joinOk(mm, 'pid-a', { league: 'shortlist' })
      joinOk(mm, 'pid-b', { league: 'shortlist' })
      joinOk(mm, 'pid-c', { league: 'shortlist' })
      joinOk(mm, 'pid-d', { league: 'shortlist' })
      expect(mm.tick()).toHaveLength(0)
      clock += 31_000 // wide tier — still out
      expect(mm.tick()).toHaveLength(0)
      expect(mm.queueSize('shortlist')).toBe(4)
    } finally {
      cleanup()
    }
  })

  test('after 60 s the first in the shortlist queue starts with whoever is there (minimum 2)', () => {
    const { mm, profiles, cleanup } = setup()
    try {
      setRating(profiles, 'pid-b', 2_000) // Δ=1000 — would never pass a tolerance tier
      joinOk(mm, 'pid-a', { league: 'shortlist' })
      joinOk(mm, 'pid-b', { league: 'shortlist' })
      clock += 59_000
      expect(mm.tick()).toHaveLength(0) // only 2 present, open window not reached
      clock += 2_000 // 61 s: the first has waited past queueOpenAfterMs
      const proposals = mm.tick()
      expect(proposals).toHaveLength(1)
      expect(proposals[0].tickets.map((t) => t.profileId)).toEqual(['pid-a', 'pid-b'])
    } finally {
      cleanup()
    }
  })

  test('a single player never matches, even past the open window (minimum 2)', () => {
    const { mm, cleanup } = setup()
    try {
      joinOk(mm, 'pid-a', { league: 'shortlist' })
      clock += 120_000
      expect(mm.tick()).toHaveLength(0)
      expect(mm.queueSize('shortlist')).toBe(1)
    } finally {
      cleanup()
    }
  })
})

describe('block F: leave / requeue / status', () => {
  test('leave removes the ticket; requeue restores it with the original joined_at', () => {
    const { mm, cleanup } = setup()
    try {
      const ta = joinOk(mm, 'pid-a')
      clock += 5_000
      joinOk(mm, 'pid-b')
      expect(mm.leave('pid-a')).toBe(true)
      expect(mm.leave('pid-ghost')).toBe(false)
      expect(mm.queueSize('heads_up')).toBe(1)
      clock += 70_000
      expect(mm.tick()).toHaveLength(0) // b alone: even the open tier needs a pair
      mm.requeue(ta)
      expect(mm.find('pid-a')?.joinedAt).toBe(ta.joinedAt) // the wait survived the requeue
      const proposals = mm.tick()
      expect(proposals).toHaveLength(1)
      // a is the older seat again → first in the proposal (the first seated is the host).
      expect(proposals[0].tickets.map((t) => t.profileId)).toEqual(['pid-a', 'pid-b'])
      // Requeueing an already-queued ticket is a no-op.
      const tc = joinOk(mm, 'pid-c')
      const sizeBefore = mm.queueSize('heads_up')
      mm.requeue(tc)
      expect(mm.queueSize('heads_up')).toBe(sizeBefore)
    } finally {
      cleanup()
    }
  })

  test('status reports the league and the waited seconds; unknown profiles get null', () => {
    const { mm, cleanup } = setup()
    try {
      joinOk(mm, 'pid-a', { league: 'shortlist' })
      clock += 5_500
      expect(mm.status('pid-a')).toEqual({ league: 'shortlist', waitedSec: 5 })
      expect(mm.status('pid-ghost')).toBeNull()
    } finally {
      cleanup()
    }
  })

  test('start() scans on the queueScanMs interval and reports through onMatchFound; stop() silences it', () => {
    jest.useFakeTimers()
    try {
      const { mm, proposals, cleanup } = setup()
      try {
        joinOk(mm, 'pid-a')
        joinOk(mm, 'pid-b')
        mm.start()
        mm.start() // idempotent: a second start must not double the interval
        jest.advanceTimersByTime(MP_CONFIG.queueScanMs)
        expect(proposals).toHaveLength(1)
        expect(proposals[0].tickets.map((t) => t.profileId)).toEqual(['pid-a', 'pid-b'])
        mm.stop()
        jest.advanceTimersByTime(MP_CONFIG.queueScanMs * 3)
        expect(proposals).toHaveLength(1) // the queue is empty and the scan is off
      } finally {
        cleanup()
      }
    } finally {
      jest.useRealTimers()
    }
  })
})