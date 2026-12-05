/**
 * Block F — the matchmaking queue core (05_RATING_ELO_SYSTEM.md §4).
 *
 * Scope: per-league queues (§4.3 — heads_up / shortlist / bo4 never mix), the ticker scan with the
 * wait-widened admission tolerance (§4.1), and the match proposals handed to the integrator (block
 * F2 wires them into rooms: `match_found` → confirm → seat everyone with auto-ready).
 *
 * Design notes (same rules as RoomServer):
 *  - the clock is injected (`now`), so the unit tests drive `tick()` by hand — no real timers;
 *  - the service is transport-agnostic: it knows nothing about sockets. The integrator maps
 *    `profileId → socket` and delivers the proposals (the `onMatchFound` callback or `tick()`'s
 *    return value);
 *  - MMR/RD are never trusted from the wire: on `join` the profile is `ensureProfile`d and the
 *    rating is read from ProfileService (owner decision: only clients with a profileId queue);
 *  - `start()`/`stop()` own the scan interval; production starts it once, tests call `tick()`.
 *
 * Admission (§4.1), evaluated per pair at the pair's effective wait — the wait of its OLDER member
 * (a pair is as old as its longest-waiting player; the owner decision for shortlist reads the same
 * way: «если первый в очереди ждёт > 60 с»):
 *   - wait ≤ queueWideAfterMs:  |ΔMMR| < queueBaseTolerance + (RD_A + RD_B) / 2 × 0.5
 *   - wait >  queueWideAfterMs: |ΔMMR| < queueWideTolerance + (RD_A + RD_B) × 0.5
 *   - wait >  queueOpenAfterMs:  no limit («матч с любым»)
 * Group size (§4.3 + owner decisions): heads_up and bo4 match in PAIRS (bo4 is a 1v1 series);
 * shortlist collects a group of 4, and once its first player has waited past queueOpenAfterMs a
 * match starts with whoever is there — minimum 2, capped at 4.
 *
 * Seat order of a proposal is FIFO (oldest first): F2 seats them in that order, so the first
 * seated is the host and its targeting preference becomes the room's (§4.3, owner decision).
 */
import { randomUUID } from 'crypto'
import { LeagueType, TargetingMode, normalizePlayerName } from '@neon-tetris/shared'
import { MP_CONFIG } from '../config/mpConfig'
import { ProfileService } from './profileService'

/** One player waiting in a queue — the wire payload frozen at join time (MMR/RD included). */
export interface QueueTicket {
  profileId: string
  /** Sanitized display name (normalizePlayerName), shown on the match-found cards. */
  name: string
  /** Pre-match MMR snapshot from ProfileService (the rating moves only at match over). */
  mmr: number
  rd: number
  league: LeagueType
  /** Attack-targeting preference; null = the server default (`top`). Never splits queues (§4.3). */
  targeting: TargetingMode | null
  /** Queue-instant timestamp (injected clock). Kept across a requeue after a declined match. */
  joinedAt: number
}

/** A formed match: the integrator confirms everyone, then seats the tickets into a room (F2). */
export interface MatchProposal {
  /** Unique per proposal; the integrator tracks the pending confirmation by it. */
  matchId: string
  league: LeagueType
  /** Seat order: oldest first (the first seated is the host). */
  tickets: QueueTicket[]
  /** Confirmation window for the pre-match popup (MP_CONFIG.matchConfirmSec). */
  confirmSec: number
  /** When the scan formed this proposal (injected clock). */
  formedAt: number
}

export type QueueJoinError =
  | 'invalid_league'
  | 'invalid_targeting'
  | 'missing_profile'
  | 'no_profile_store'
  | 'already_queued'

export interface MatchmakerOptions {
  now?: () => number
  /**
   * The profile store the queue reads MMR/RD from (and creates missing profiles in). Without it
   * `join` refuses — a queue entry must carry a real rating (owner decision: profileId required).
   */
  profileService?: ProfileService
  /** Called by the internal scan interval (started with `start()`) for every formed proposal. */
  onMatchFound?: (proposal: MatchProposal) => void
}

const LEAGUE_SET = new Set<string>(['heads_up', 'shortlist', 'bo4'])
const LEAGUES: LeagueType[] = ['heads_up', 'shortlist', 'bo4']
const TARGETING_SET = new Set<string>(['top', 'all', 'random'])

/** shortlist collects a group of this many (GDD §3.1: 4-player last-man-standing). */
const SHORTLIST_GROUP = 4

export class Matchmaker {
  private queues = new Map<LeagueType, QueueTicket[]>()
  private readonly now: () => number
  private readonly profileService: ProfileService | null
  private readonly onMatchFound: ((proposal: MatchProposal) => void) | null
  private scanTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: MatchmakerOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.profileService = options.profileService ?? null
    this.onMatchFound = options.onMatchFound ?? null
  }

  // ====== scan interval ======

  /**
   * Start the periodic scan (§4.1: «каждые 2 секунды сервер сканирует очередь»). Every formed
   * proposal is handed to `onMatchFound` (tick() fires it) — production only needs start(); tests
   * drive tick() directly. unref(): the timer must not hold the event loop open. Idempotent.
   */
  start(): void {
    if (this.scanTimer) return
    this.scanTimer = setInterval(() => this.tick(), MP_CONFIG.queueScanMs)
    this.scanTimer.unref?.()
  }

  /** Stop the scan (tests, graceful shutdown). Idempotent. */
  stop(): void {
    if (this.scanTimer) {
      clearInterval(this.scanTimer)
      this.scanTimer = null
    }
  }

  // ====== queue commands ======

  /**
   * Enqueue a player. `profileId` is required (owner decision: only clients with a profile queue —
   * the client always generates one, block E1) and is expected pre-sanitized by the transport
   * layer; the rating is read from the profile store, never from the wire. A duplicate join of a
   * profile already in any queue is refused (`already_queued`) — the client must leave first.
   */
  join(input: {
    profileId?: string
    name?: string
    league?: string
    targeting?: string
  }): { ok: true; ticket: QueueTicket } | { ok: false; error: QueueJoinError } {
    const league = input.league == null ? ('heads_up' as LeagueType) : input.league
    if (!LEAGUE_SET.has(league)) return { ok: false, error: 'invalid_league' }
    // A *present* unknown targeting is rejected like everywhere else; absent means "no preference".
    let targeting: TargetingMode | null = null
    if (input.targeting != null) {
      if (!TARGETING_SET.has(input.targeting)) return { ok: false, error: 'invalid_targeting' }
      targeting = input.targeting as TargetingMode
    }
    const profileId = typeof input.profileId === 'string' ? input.profileId.trim() : ''
    if (!profileId) return { ok: false, error: 'missing_profile' }
    if (!this.profileService) return { ok: false, error: 'no_profile_store' }
    if (this.find(profileId)) return { ok: false, error: 'already_queued' }

    const name = normalizePlayerName(input.name)
    const prof = this.profileService.ensureProfile(profileId, name)
    const ticket: QueueTicket = {
      profileId,
      name: prof.name || name,
      mmr: prof.mmr,
      rd: prof.rd,
      league: league as LeagueType,
      targeting,
      joinedAt: this.now(),
    }
    const q = this.queues.get(ticket.league) ?? []
    q.push(ticket)
    this.queues.set(ticket.league, q)
    return { ok: true, ticket }
  }

  /** Remove a player from their queue (queue_leave, or the declining side of a timed-out match). */
  leave(profileId: string): boolean {
    for (const q of this.queues.values()) {
      const at = q.findIndex((t) => t.profileId === profileId)
      if (at >= 0) {
        q.splice(at, 1)
        return true
      }
    }
    return false
  }

  /**
   * Put a proposed ticket back into its queue *keeping joined_at* (F2: one player declines or
   * times out of a match — the others return to the search with their original wait). A no-op if
   * the profile is queued already or the ticket belongs to no queue.
   */
  requeue(ticket: QueueTicket): void {
    if (this.find(ticket.profileId)) return
    const q = this.queues.get(ticket.league) ?? []
    q.push(ticket)
    this.queues.set(ticket.league, q)
  }

  // ====== the scan ======

  /**
   * One scan pass (§4.1): form every match the queues allow right now, hand each proposal to
   * `onMatchFound` and return the same list. Matched tickets leave their queue here — the
   * integrator requeues or drops them depending on the confirm/decline outcome. Both the interval
   * (start()) and a direct call fire the callback exactly once per proposal, so tests can drive
   * tick() by hand and still observe what production would deliver.
   */
  tick(): MatchProposal[] {
    const proposals: MatchProposal[] = []
    for (const league of LEAGUES) {
      const q = this.queues.get(league)
      if (!q || q.length < 2) continue
      // FIFO: the longest-waiting player is matched first and picks its partner first.
      const ordered = [...q].sort((a, b) => a.joinedAt - b.joinedAt)
      if (league === 'shortlist') {
        const proposal = this.formShortlist(ordered)
        if (proposal) {
          proposals.push(proposal)
          // Matched tickets leave the queue here, exactly like the pair branch below.
          this.removeProfiles(league, new Set(proposal.tickets.map((t) => t.profileId)))
        }
      } else {
        const consumed = new Set<string>()
        for (const a of ordered) {
          if (consumed.has(a.profileId)) continue
          for (const b of ordered) {
            if (b === a || consumed.has(b.profileId)) continue
            // The pair's effective wait is the older member's (a.joinedAt ≤ b.joinedAt).
            if (this.admissible(a, b, this.now() - a.joinedAt)) {
              consumed.add(a.profileId)
              consumed.add(b.profileId)
              proposals.push(this.form(league, [a, b]))
              break
            }
          }
        }
        if (consumed.size > 0) this.removeProfiles(league, consumed)
      }
    }
    for (const proposal of proposals) this.onMatchFound?.(proposal)
    return proposals
  }

  /**
   * Shortlist (§4.3 + owner decision): collect a group of 4 — every member must be admissible
   * against every other at the group's effective wait (the FIRST player's). Once the first has
   * waited past queueOpenAfterMs, the tolerance is lifted and the match starts with whoever is
   * there: minimum 2, capped at the group size. Fewer than 4 under a tight tolerance → keep
   * waiting (the next tick re-runs the greedy collection).
   */
  private formShortlist(ordered: QueueTicket[]): MatchProposal | null {
    const first = ordered[0]
    const waited = this.now() - first.joinedAt
    const open = waited > MP_CONFIG.queueOpenAfterMs
    const group: QueueTicket[] = [first]
    if (open) {
      for (const t of ordered) {
        if (group.length >= SHORTLIST_GROUP) break
        if (t !== first) group.push(t)
      }
      if (group.length < 2) return null // one lonely player keeps waiting (minimum 2)
    } else {
      for (const t of ordered) {
        if (group.length >= SHORTLIST_GROUP) break
        if (t !== first && group.every((g) => this.admissible(g, t, waited))) group.push(t)
      }
      if (group.length < SHORTLIST_GROUP) return null // the fourth is still coming
    }
    return this.form('shortlist', group)
  }

  /**
   * The §4.1 admission test for one pair at `waitedMs` (the older member's wait). Strict `<` per
   * the spec; the open tier (past queueOpenAfterMs) admits anybody («матч с любым»).
   */
  private admissible(a: QueueTicket, b: QueueTicket, waitedMs: number): boolean {
    if (waitedMs > MP_CONFIG.queueOpenAfterMs) return true
    const delta = Math.abs(a.mmr - b.mmr)
    if (waitedMs > MP_CONFIG.queueWideAfterMs) {
      return delta < MP_CONFIG.queueWideTolerance + (a.rd + b.rd) * 0.5
    }
    return delta < MP_CONFIG.queueBaseTolerance + ((a.rd + b.rd) / 2) * 0.5
  }

  private form(league: LeagueType, tickets: QueueTicket[]): MatchProposal {
    return {
      matchId: randomUUID(),
      league,
      tickets,
      confirmSec: MP_CONFIG.matchConfirmSec,
      formedAt: this.now(),
    }
  }

  // ====== introspection (F2 sends queue_status from these) ======

  /** The ticket a profileId waits with, in any queue, or null. */
  find(profileId: string): QueueTicket | null {
    for (const q of this.queues.values()) {
      const t = q.find((ticket) => ticket.profileId === profileId)
      if (t) return t
    }
    return null
  }

  /** Queue size of a league (0 when the league has no queue). */
  queueSize(league: LeagueType): number {
    return this.queues.get(league)?.length ?? 0
  }

  /** Total players waiting across all queues (health/observability). */
  get queuedCount(): number {
    let n = 0
    for (const q of this.queues.values()) n += q.length
    return n
  }

  /**
   * The client-facing queue status: league + whole seconds waited (injected clock). Null when the
   * profile is not queued (the F2 handler answers `queue_status` from this).
   */
  status(profileId: string): { league: LeagueType; waitedSec: number } | null {
    const t = this.find(profileId)
    if (!t) return null
    return { league: t.league, waitedSec: Math.max(0, Math.floor((this.now() - t.joinedAt) / 1000)) }
  }

  private removeProfiles(league: LeagueType, profileIds: Set<string>): void {
    const q = this.queues.get(league)
    if (!q) return
    this.queues.set(league, q.filter((t) => !profileIds.has(t.profileId)))
  }
}