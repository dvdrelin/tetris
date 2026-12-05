/**
 * Block E — the public lobby list over REST (GET /api/mp/rooms). The room list is polled by the
 * lobby screen; keeping it off the WS protocol means a browsing client needs no room connection
 * and the room server's message budget stays a game concern. Projection only: `RoomServer.listRooms`
 * never exposes passwords, player ids or chat.
 */
import express from 'express'
import type { LeagueType, RoomListItem } from '@neon-tetris/shared'

/** The slice of RoomServer the lobby list needs (keeps this router testable without a socket server). */
export interface RoomListSource {
  listRooms(league?: LeagueType): RoomListItem[]
}

const LEAGUES = new Set<string>(['heads_up', 'shortlist', 'bo4'])

export function createMpRoomsRouter(source: RoomListSource): express.Router {
  const router = express.Router()

  router.get('/rooms', (req, res) => {
    const leagueRaw = req.query.league
    if (leagueRaw !== undefined && (typeof leagueRaw !== 'string' || !LEAGUES.has(leagueRaw))) {
      res.status(400).json({ error: 'Unknown league (heads_up | shortlist | bo4)' })
      return
    }
    res.json({ rooms: source.listRooms(leagueRaw as LeagueType | undefined) })
  })

  return router
}