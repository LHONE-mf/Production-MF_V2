import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { hashSecret } from '../db.js'
import type { Inbound } from '../inventory.js'
import type { LightMyRequestResponse } from 'fastify'

export type RawReceipt = { eventId: string; payload: Inbound }
export type Headers = Record<string, string>
export type Stockkeeper = { author: string; device: string; access: Headers; sign: (fields: Buffer) => string }
type Response = Pick<LightMyRequestResponse, 'statusCode' | 'body' | 'json' | 'headers'>
export type Request = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, headers?: Headers, body?: object, loseReceipt?: boolean) => Promise<Response>

export function expect(response: Response, status: number, code?: string) {
  assert.equal(response.statusCode, status, response.body)
  const result = response.body ? response.json() : undefined
  if (code) assert.equal(result.code, code)
  return result
}

export function operatorDelivery(owner: Pool, org: string, request: Request,
  operator: Headers, receiver: string, operatorDevice: string, operation: string, startId: string) {
  return async function deliver(path: string, input: object) {
    const access = { ...operator, 'idempotency-key': randomUUID() }
    const post = (lose = false) => request('POST', path, access, input, lose)
    if (process.env.C218_TEST_TLS_DIR) await assert.rejects(post(true), /Receipt lost after commit/)
    else expect(await post(), 201)
    const { rows } = await owner.query(`
      SELECT e.original, e.original_hash, c.response FROM server_events e
      JOIN event_processing p USING(event_id)
      JOIN command_idempotency c ON c.org_id=e.org_id AND c.operation=e.kind AND c.request_id=$2
        AND c.actor_scope=$3 AND c.status_code=201
      JOIN security_audit s ON s.org_id=e.org_id AND s.action=e.kind AND s.detail->>'eventId'=e.event_id::text
        AND s.actor_id=e.author_id AND s.device_id=e.device_id
      WHERE e.org_id=$1 AND e.event_id::text=c.response->>'eventId'
        AND p.status='applied' AND e.author_id=$4 AND e.device_id=$5`,
    [org, access['idempotency-key'], receiver + ':' + operatorDevice, receiver, operatorDevice])
    assert.equal(rows.length, 1)
    const [saved] = rows
    const receipt = expect(await post(), 201)
    assert.deepEqual(receipt, saved.response)
    assert.deepEqual(expect(await post(), 201), receipt)
    assert.deepEqual(saved.original_hash, hashSecret(saved.original))
    const original = JSON.parse(saved.original)
    assert.deepEqual([original.eventId, original.requestId, original.authorId, original.deviceId, receipt.startAuthorizationId,
      receipt.operationId, receipt.authorId], [receipt.eventId, access['idempotency-key'], receiver, operatorDevice,
      startId, operation, receiver])
    assert.equal(original.payload.startAuthorizationId ?? original.startAuthorizationId, startId)
    assert.equal(original.payload.operationId ?? original.operationId, operation)
    for (const [field, value] of Object.entries(input)) assert.equal(original.payload[field], value)
    return { receipt, original }
  }
}

type Output = {
  positionId: string; handlingUnitId: string; outputLotId: string; resultEventId: string; eventId: string
  movementId: string; submissionEventId: string; startAuthorizationId: string
}

type Ledger = {
  positions: { id: string }[]; reserves: { id: string }[]; movements: { id: string }[]; authorizations: unknown[]
}

export async function verifyProductionChain(owner: Pool, org: string, raw: RawReceipt,
  produced: Output, debit: { eventId: string; reservationId: string; movementId: string }, output: Output,
  before: Ledger, after: Ledger) {
  assert.deepEqual(after.authorizations, before.authorizations)
  assert.deepEqual(after.reserves, before.reserves.map(r =>
    r.id === debit.reservationId ? { ...r, remaining: 0 } : r))
  assert.equal(after.positions.length, before.positions.length + 1)
  assert.deepEqual(after.positions.filter(p => p.id !== output.positionId), before.positions.map(p =>
    p.id === produced.positionId ? { ...p, physical_quantity: 0 } : p))
  assert.equal(after.movements.length, before.movements.length + 2)
  assert.deepEqual(after.movements.filter(m => m.id !== debit.movementId && m.id !== output.movementId), before.movements)

  const positions = [raw.payload.positionId, produced.positionId, output.positionId]
  const { rows } = await owner.query(`
    SELECT m.id, m.kind, m.action_id, m.quantity, m.position_id, p.physical_quantity, p.handling_unit_id, p.lot_id,
      r.id AS reservation, r.remaining, r.authorization_id, e.event_id, e.original, e.original_hash, ep.status
    FROM stock_movements m JOIN stock_positions p ON (p.org_id,p.id)=(m.org_id,m.position_id)
    JOIN physical_actions a ON (a.org_id,a.action_id)=(m.org_id,m.action_id)
    JOIN server_events e ON (e.org_id,e.event_id)=(a.org_id,a.event_id)
    JOIN event_processing ep ON ep.event_id=e.event_id
    LEFT JOIN reservations r ON (r.org_id,r.id,r.position_id)=(m.org_id,m.reservation_id,m.position_id)
    WHERE m.org_id=$1 AND m.position_id=ANY($2::uuid[])
    ORDER BY array_position($2::uuid[],m.position_id), m.quantity DESC`, [org, positions])
  assert.deepEqual(rows.map(row => [row.position_id, row.kind, row.quantity, row.physical_quantity, row.remaining]), [
    [positions[0], 'inventory_inbound', '8', '0', null], [positions[0], 'consumption', '-8', '0', '0'],
    [positions[1], 'output', '1000', '0', null], [positions[1], 'consumption', '-1000', '0', '0'],
    [positions[2], 'output', '1000', '1000', null],
  ])
  const [receipt, firstDraw, firstResult, secondDraw, secondResult] = rows
  assert.equal(receipt.event_id, raw.eventId)
  assert.equal(receipt.original, JSON.stringify(raw))
  assert.deepEqual([secondDraw.id, secondDraw.event_id, secondDraw.reservation],
    [debit.movementId, debit.eventId, debit.reservationId])
  for (const row of rows) {
    assert.equal(row.status, 'applied')
    if (row !== receipt) assert.deepEqual(row.original_hash, hashSecret(row.original))
  }
  for (const [draw, result, close] of [[firstDraw, firstResult, produced], [secondDraw, secondResult, output]] as const) {
    const closed = await owner.query(`
      SELECT e.original::jsonb AS body FROM server_events e JOIN event_processing ep USING(event_id)
      WHERE e.org_id=$1 AND e.event_id=$2 AND e.kind='operation_closed' AND ep.status='applied'
        AND e.original_hash=sha256(convert_to(e.original,'UTF8'))`, [org, close.eventId])
    assert.equal(closed.rowCount, 1)
    assert.equal(closed.rows[0].body.resultEventId, result.event_id)
    const input = JSON.parse(draw.original)
    const original = JSON.parse(result.original)
    assert.equal(input.physicalActionId.toLowerCase(), draw.action_id)
    assert.equal(original.physicalActionId, result.action_id)
    assert.deepEqual([draw.authorization_id, input.payload.movementId, input.payload.handlingUnitId, input.payload.lotId],
      [close.startAuthorizationId, draw.id, draw.handling_unit_id, draw.lot_id])
    assert.deepEqual([result.id, result.event_id, result.handling_unit_id, result.lot_id, original.submissionEventId],
      [close.movementId, close.resultEventId, close.handlingUnitId, close.outputLotId, close.submissionEventId])
    assert.deepEqual(original.payload.parameters.inputs,
      [{ actionId: input.physicalActionId.toLowerCase(), eventId: draw.event_id, lotId: draw.lot_id }])
  }
  console.log('T03 raw receipt', raw.eventId, '→ produced package', produced.handlingUnitId,
    '→ consumed 1000 g, stock/reserve 0/0 → new package', output.handlingUnitId)
}
