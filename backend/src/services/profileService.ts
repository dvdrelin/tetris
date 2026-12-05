// Block E5 — the player profile store and the rating orchestration.
//
// Persistence follows ScoreService (a JSON file, written atomically via tmp+rename): one record per
// anonymous `profileId`, kept in backend/data/players.json. The rating *math* lives in
// shared/src/domain/rating.ts (pure); this service owns the stateful part — loading the field's
// pre-match MMRs, applying the simplified Glicko-2 delta + EXP/level/tier, and writing back.
//
// Tiers and levels are *derived* (tierForMmr / levelFromExp) but snapshotted onto the record on
// every match so the API can serve them without recomputation; they are always recomputed, so they
// never drift from mmr/exp.
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync } from 'fs'
import { dirname, join } from 'path'
import {
  START_MMR,
  START_RD,
  START_SIGMA,
  kFactorFor,
  headsUpSValue,
  ffaSValue,
  applyEliminationPenalty,
  expectedScore,
  ffaExpectedScore,
  mmrDelta,
  evolveRd,
  expForPlacement,
  durationBonus,
  EXP_PER_PERFECT_CLEAR,
  levelFromExp,
  tierForMmr,
} from '@neon-tetris/shared'
import type { RatingLeague, TierId } from '@neon-tetris/shared'

export interface PlayerProfileRecord {
  profileId: string
  name: string
  mmr: number
  rd: number
  sigma: number
  peakMmr: number
  /** Total EXP ever earned (the source of truth for the level). */
  exp: number
  /** Snapshot of levelFromExp(exp), refreshed on every match. */
  level: number
  /** Snapshot of tierForMmr(mmr), refreshed on every match. */
  tier: TierId
  gamesPlayed: number
  wins: number
  totalLinesCleared: number
  /** Block G (doc §2.1): lifetime perfect clears — the PC EXP bonus source. */
  perfectClears: number
  /** Block G: lifetime attack rows actually delivered (cap-trimmed; PLAN_BLOCK_G decision 5). */
  totalAttacksSent: number
  /** Block G: lifetime attack rows neutralised (counteract + perfect-clear immunity). */
  totalAttacksNullified: number
  /** Block H (§1/§6): the best (highest) certified Match Score across rated matches. */
  bestScore: number
  /** ISO timestamp of the last rated match, or null before the first. */
  lastMatchAt: string | null
}

export interface ProfileServiceOptions {
  dbPath?: string
}

const DEFAULT_DB_PATH = join(__dirname, '..', '..', 'data', 'players.json')

function loadProfiles(dbPath: string): Record<string, PlayerProfileRecord> {
  const dir = dirname(dbPath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  if (!existsSync(dbPath)) return {} // a fresh install simply has no profiles yet
  try {
    const parsed = JSON.parse(readFileSync(dbPath, 'utf-8'))
    // Block G: records written before the counter fields existed simply lack them — normalise
    // old saves to zero instead of poisoning the accumulation with undefined.
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const rec of Object.values(parsed) as PlayerProfileRecord[]) {
        if (typeof rec?.perfectClears !== 'number') rec.perfectClears = 0
        if (typeof rec?.totalAttacksSent !== 'number') rec.totalAttacksSent = 0
        if (typeof rec?.totalAttacksNullified !== 'number') rec.totalAttacksNullified = 0
        if (typeof rec?.bestScore !== 'number') rec.bestScore = 0
      }
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (err) {
    console.warn('ProfileService: failed to load players.json:', err)
    return {}
  }
}

function saveProfiles(dbPath: string, profiles: Record<string, PlayerProfileRecord>): void {
  const dir = dirname(dbPath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const tmpPath = `${dbPath}.tmp`
  writeFileSync(tmpPath, JSON.stringify(profiles, null, 2))
  renameSync(tmpPath, dbPath)
}

/** Hygiene (PLAN_BLOCK_H H3 note): floor a possibly-garbage stat to a safe non-negative integer —
 *  NaN/Infinity/negative/undefined all become 0 instead of poisoning the lifetime counters. */
function safeNonNegativeInt(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

/** One seat in a finished match, as the room server sees it at the final whistle. */
export interface MatchParticipantInput {
  playerId: string
  /** Anonymous profile id; seats without one are not rated (skipped). */
  profileId?: string
  name: string
  /** 1 = winner … N = last. Within the full field. */
  placement: number
  /** Certified lines cleared in the match (or series, for bo4). */
  lines: number
  /** P5: a disconnect/AFK halves the honest S-value (floored at -0.2). */
  disconnected?: boolean
  /** Block G: perfect clears in the match (or series) — +10 EXP each (doc §2.1). */
  perfectClears?: number
  /** Block G: attack rows delivered (cap-trimmed). */
  attacksSent?: number
  /** Block G: attack rows neutralised (counteract + PC immunity). */
  attacksNullified?: number
  /** Block H: the certified Match Score of the match (or series) — feeds best_score. */
  score?: number
}

/** Block G: per-seat match stats the room server hands to the rating (server-side, not protocol). */
export interface ParticipantMatchStats {
  perfectClears: number
  attacksSent: number
  attacksNullified: number
}

export interface ApplyMatchOptions {
  league: RatingLeague
  /** Wall-clock match (or series) length — drives the +5 duration EXP bonus. */
  durationMs: number
  participants: MatchParticipantInput[]
}

/** The per-seat rating delta handed back to the room server to attach to MatchResult. */
export interface PlayerMatchRatingUpdate {
  playerId: string
  profileId: string
  mmrDelta: number
  newMmr: number
  tier: TierId
  expGained: number
  newLevel: number
  levelUp: boolean
  placement: number
}

export class ProfileService {
  private profiles: Record<string, PlayerProfileRecord>
  private readonly dbPath: string

  constructor(options?: ProfileServiceOptions) {
    this.dbPath = options?.dbPath ?? DEFAULT_DB_PATH
    this.profiles = loadProfiles(this.dbPath)
  }

  getProfile(profileId: string): PlayerProfileRecord | null {
    return this.profiles[profileId] ?? null
  }

  /** The record for a profileId, creating it at the starting values on first sight. */
  ensureProfile(profileId: string, name: string): PlayerProfileRecord {
    let prof = this.profiles[profileId]
    if (!prof) {
      prof = {
        profileId,
        name,
        mmr: START_MMR,
        rd: START_RD,
        sigma: START_SIGMA,
        peakMmr: START_MMR,
        exp: 0,
        level: 1,
        tier: tierForMmr(START_MMR).id,
        gamesPlayed: 0,
        wins: 0,
        totalLinesCleared: 0,
        perfectClears: 0,
        totalAttacksSent: 0,
        totalAttacksNullified: 0,
        bestScore: 0,
        lastMatchAt: null,
      }
      this.profiles[profileId] = prof
    }
    if (name) prof.name = name
    return prof
  }

  /**
   * Rate a finished match (or bo4 series): one update per rated seat. Expected scores use each
   * seat's *pre-match* MMR against the rest of the field, so the whole batch is computed before any
   * profile is written. Seats without a profileId are skipped (not rated).
   */
  applyMatchResults(options: ApplyMatchOptions): PlayerMatchRatingUpdate[] {
    const { league, durationMs, participants } = options
    const k = kFactorFor(league)
    const now = Date.now()
    // Field size for the P5 S-value interpolation is the *whole* field (a seat's placement is
    // relative to everyone who started), even if a seat ends up unrated.
    const total = participants.length

    const rated = participants.filter((p) => Boolean(p.profileId))
    // Snapshot the pre-match MMRs first — Expected must see the field as it was, not as it lands.
    const preMmr = new Map<string, number>()
    for (const p of rated) {
      const prof = this.ensureProfile(p.profileId as string, p.name)
      preMmr.set(p.profileId as string, prof.mmr)
    }

    const updates: PlayerMatchRatingUpdate[] = []
    for (const p of rated) {
      const profileId = p.profileId as string
      const prof = this.profiles[profileId]
      const opponents = rated
        .filter((q) => (q.profileId as string) !== profileId)
        .map((q) => preMmr.get(q.profileId as string) as number)

      // P5 S-value: heads-up is classic 1/0; every other league interpolates across the field.
      let s =
        league === 'heads_up' ? headsUpSValue(p.placement === 1) : ffaSValue(p.placement, total)
      s = applyEliminationPenalty(s, p.disconnected === true)

      const expected =
        league === 'heads_up'
          ? opponents.length > 0
            ? expectedScore(prof.mmr, opponents[0])
            : 0.5
          : ffaExpectedScore(prof.mmr, opponents)

      const mmrDeltaValue = mmrDelta(k, s, expected)
      const newMmr = Math.max(0, prof.mmr + mmrDeltaValue)

      const daysSince = prof.lastMatchAt
        ? Math.max(0, (now - Date.parse(prof.lastMatchAt)) / 86_400_000)
        : 0
      const newRd = evolveRd(prof.rd, prof.sigma, daysSince)

      // Block G: the PC bonus rides on top of placement + duration EXP (doc §2.1).
      const perfectClears = safeNonNegativeInt(p.perfectClears)
      const expGained =
        expForPlacement(p.placement) + durationBonus(durationMs) + EXP_PER_PERFECT_CLEAR * perfectClears
      const newExp = prof.exp + expGained
      const progress = levelFromExp(newExp)
      const tier = tierForMmr(newMmr)
      const oldLevel = prof.level

      prof.name = p.name || prof.name
      prof.mmr = newMmr
      prof.rd = newRd
      prof.peakMmr = Math.max(prof.peakMmr, newMmr)
      prof.exp = newExp
      prof.level = progress.level
      prof.tier = tier.id
      prof.gamesPlayed += 1
      if (p.placement === 1) prof.wins += 1
      prof.totalLinesCleared += safeNonNegativeInt(p.lines)
      // Block G: lifetime counters (server-side stats; exposed via GET /api/mp/profile).
      prof.perfectClears += perfectClears
      prof.totalAttacksSent += safeNonNegativeInt(p.attacksSent)
      prof.totalAttacksNullified += safeNonNegativeInt(p.attacksNullified)
      // Block H (§1/§6): best_score keeps the highest certified score ever posted (garbage-safe:
      // negative/NaN/missing floor to zero and never lower the stored best).
      const rawScore = p.score ?? 0
      prof.bestScore = Math.max(prof.bestScore, safeNonNegativeInt(rawScore))
      prof.lastMatchAt = new Date(now).toISOString()

      updates.push({
        playerId: p.playerId,
        profileId,
        mmrDelta: mmrDeltaValue,
        newMmr,
        tier: tier.id,
        expGained,
        newLevel: progress.level,
        levelUp: progress.level > oldLevel,
        placement: p.placement,
      })
    }

    if (updates.length > 0) saveProfiles(this.dbPath, this.profiles)
    return updates
  }

  /** Highest-MMR profiles first — the seed of a future MP leaderboard (matchmaking is out of E). */
  getTopPlayers(limit = 10): PlayerProfileRecord[] {
    return Object.values(this.profiles)
      .sort((a, b) => b.mmr - a.mmr)
      .slice(0, limit)
  }
}