// Block E — GET /api/mp/rooms: the public lobby list over REST. Two angles: the router's own
// contract (league filter validation, JSON shape) against a stub source, and the real wiring
// (RoomServer.listRooms behind the endpoint) driven through a fake socket like the room suite.
import express from 'express'
import { EventEmitter } from 'events'
// NOTE: @types/supertest is not installed in this workspace, so the import is untyped.
import request from 'supertest'
import { ClientMsgType, ServerMsgType, type RoomListItem } from '@neon-tetris/shared'
import { RoomServer, ClientSocket } from '../../src/servers/roomServer'
import { createMpRoomsRouter } from '../../src/routes/mpRoomsRouter'

class FakeSocket extends EventEmitter implements ClientSocket {
  readyState = 1
  sent: any[] = []
  send(data: string): void { this.sent.push(JSON.parse(data)) }
  close(): void { this.emit('close') }
  terminate(): void { /* noop */ }
  emitMessage(obj: unknown): void { this.emit('message', JSON.stringify(obj)) }
  lastOf(type: ServerMsgType): any {
    const all = this.sent.filter((m) => m.type === type)
    return all[all.length - 1]
  }
}

describe('mpRoomsRouter (stub source)', () => {
  const app = express()
  const rooms: RoomListItem[] = [
    { code: 'AB12', name: 'Битва', league: 'heads_up', targeting: 'top', locked: false, players: 1, maxPlayers: 2, phase: 'lobby', hostName: 'Host' },
    { code: 'CD34', name: 'Королевская', league: 'shortlist', targeting: 'all', locked: true, players: 3, maxPlayers: 4, phase: 'playing', hostName: 'Queen' },
  ]
  app.use(express.json())
  app.use('/api/mp', createMpRoomsRouter({ listRooms: (league) => rooms.filter((r) => !league || r.league === league) }))

  test('GET /api/mp/rooms answers the whole list', async () => {
    const res = await request(app).get('/api/mp/rooms')
    expect(res.status).toBe(200)
    expect(res.body.rooms).toHaveLength(2)
    expect(res.body.rooms[0]).toMatchObject({ code: 'AB12', locked: false })
  })

  test('the league filter narrows the list', async () => {
    const res = await request(app).get('/api/mp/rooms?league=shortlist')
    expect(res.status).toBe(200)
    expect(res.body.rooms).toHaveLength(1)
    expect(res.body.rooms[0].code).toBe('CD34')
  })

  test('an unknown league is a 400, not an empty list', async () => {
    const res = await request(app).get('/api/mp/rooms?league=battle_royale')
    expect(res.status).toBe(400)
  })
})

describe('mpRoomsRouter (real RoomServer behind it)', () => {
  test('a created room shows up over HTTP with the public projection', async () => {
    const roomServer = new RoomServer()
    const app = express()
    app.use(express.json())
    app.use('/api/mp', createMpRoomsRouter(roomServer))

    const before = await request(app).get('/api/mp/rooms')
    expect(before.body.rooms).toEqual([])

    const ws = new FakeSocket()
    roomServer.handleConnection(ws)
    ws.emitMessage({ type: ClientMsgType.CreateRoom, payload: { name: 'Host', roomName: 'Вечерняя', league: 'shortlist', targeting: 'random', password: '7777' } })
    const code = ws.lastOf(ServerMsgType.RoomCreated).payload.room.code

    const res = await request(app).get('/api/mp/rooms')
    expect(res.body.rooms).toHaveLength(1)
    expect(res.body.rooms[0]).toMatchObject({
      code, name: 'Вечерняя', league: 'shortlist', targeting: 'random',
      locked: true, players: 1, maxPlayers: 4, phase: 'lobby', hostName: 'Host',
    })
    // The password never travels — not in the list, not anywhere.
    expect(JSON.stringify(res.body)).not.toContain('7777')
  })
})