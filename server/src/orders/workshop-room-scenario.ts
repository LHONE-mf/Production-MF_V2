import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { LightMyRequestResponse } from 'fastify'
import type { Pool } from 'pg'

type Headers = Record<string, string>
type Request = (method: 'GET' | 'PUT' | 'POST', path: string, body?: object, headers?: Headers) => PromiseLike<LightMyRequestResponse>

export async function verifyWorkshopRoom({ request, owner, db, chief, otherChief, mobile, workshopId, otherWorkshop, store, outside }: {
  request: Request; owner: Pool; db: Pool; chief: Headers; otherChief: Headers; mobile: Headers
  workshopId: string; otherWorkshop: string; store: string; outside: string
}) {
  const path = `/inventory/workshops/${workshopId}/room`
  const keyed = (session: Headers, key = randomUUID()) => ({ ...session, 'idempotency-key': key })
  const read = (session: Headers, url = path) => request('GET', url, undefined, session)
  const bind = (locationId: string, headers = keyed(chief), url = path) =>
    request('PUT', url, { locationId }, headers)
  const expect = (response: LightMyRequestResponse, status: number) => {
    assert.equal(response.statusCode, status, response.body)
    return response.json()
  }
  const warehouseState = `SELECT (SELECT jsonb_agg(p) FROM stock_positions p) AS positions,
    (SELECT jsonb_agg(m) FROM stock_movements m) AS movements,
    (SELECT jsonb_agg(r) FROM reservations r) AS reservations`
  const before = (await owner.query(warehouseState)).rows
  assert.deepEqual(expect(await read(chief), 200), { workshopId, locationId: null })
  expect(await read(mobile), 403)
  expect(await read(otherChief), 404)
  expect(await bind(store, keyed(mobile)), 403)
  expect(await bind(store, keyed(otherChief)), 404)
  const foreign = expect(await request('POST', '/inventory/locations', { workshopId: otherWorkshop, code: 'Чужое место' },
    keyed(otherChief)), 201).locationId
  expect(await bind(outside), 404)
  expect(await bind(foreign), 404)
  assert.deepEqual(expect(await read(chief), 200), { workshopId, locationId: null })
  const headers = keyed(chief)
  const expected = { workshopId, locationId: store }
  assert.deepEqual(expect(await bind(store, headers), 200), expected)
  assert.deepEqual(expect(await bind(store, headers), 200), expected)
  assert.deepEqual(expect(await bind(store), 200), expected)
  assert.equal(expect(await bind(outside, headers), 409).code, 'idempotency_mismatch')
  assert.equal(expect(await bind(outside), 409).code, 'workshop_room_already_bound')
  assert.deepEqual(expect(await read(chief), 200), expected)
  assert.equal((await owner.query("SELECT count(*)::int AS count FROM security_audit WHERE action='workshop_room_bound'")).rows[0].count, 1)
  await assert.rejects(db.query(`UPDATE workshop_rooms SET location_id=$1`, [outside]), { code: '42501' })
  await assert.rejects(db.query(`INSERT INTO workshop_rooms SELECT org_id,workshop_id,$2 FROM locations WHERE id=$1`,
    [outside, store]), { code: '23503' })
  assert.deepEqual((await owner.query(warehouseState)).rows, before)
}
