/**
 * Block E5 — the player profile read (GET /api/mp/profile?profileId=...). The lobby screen uses it
 * to show the player's own tier / level / MMR *before* a match; the per-match rating delta rides
 * back on `match_over` (MatchResult.rating). Read-only: a profile that has never been rated returns
 * `null` and the client renders the starting values (START_MMR → Silver I, level 1).
 */
import express from 'express'
import { isValidProfileId } from '@neon-tetris/shared'
import type { ProfileService } from '../services/profileService'

export function createMpProfileRouter(profileService: ProfileService): express.Router {
  const router = express.Router()

  router.get('/profile', (req, res) => {
    const profileId = typeof req.query.profileId === 'string' ? req.query.profileId : ''
    if (!isValidProfileId(profileId)) {
      res.status(400).json({ error: 'Missing or invalid profileId' })
      return
    }
    res.json({ profile: profileService.getProfile(profileId) })
  })

  return router
}