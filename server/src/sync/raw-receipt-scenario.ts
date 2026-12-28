import assert from 'node:assert/strict'
import { randomUUID, verify } from 'node:crypto'
import type { Pool } from 'pg'
import { canonicalJson, hashSecret } from '../db.js'
import { expect, type Request, type Stockkeeper } from '../orders/production-chain-scenario.js'
import { signedEventFields, type InboundEvent } from './sync-event.js'

export async function receiveSignedRaw(owner: Pool, org: string, productionRequest: Request,
  stockkeeper: Stockkeeper, itemId: string, locationId: string) {
  const bootMarker = '42'
  const permit = expect(await productionRequest('POST', '/auth/offline-permit',
    { ...stockkeeper.access, 'idempotency-key': randomUUID() }, { bootMarker }), 200)
  const event: InboundEvent = { envelopeVersion: 2, eventId: randomUUID(), type: 'inventory_inbound',
    authorId: stockkeeper.author, deviceId: stockkeeper.device, occurredAt: permit.issuedAt,
    physicalActionId: randomUUID(), files: [], dependencies: [],
    offlineProof: { signedPermit: permit.signedPermit, anchorId: permit.permitId, bootMarker, elapsedMillis: 0 },
    payload: { itemId, locationId, positionId: randomUUID(), lotId: randomUUID(), lotNumber: 'T03-RAW-QC',
      supplier: 'Учебный поставщик сырья', arrivedAt: permit.issuedAt, arrivalAtCapture: true, anchorUncertaintyMillis: 1,
      quantity: '8', packaging: [{ handlingUnitId: randomUUID(), code: 'T03-RAW-QC', kind: 'Пакет', quantity: '8' }] } }
  event.deviceSignature = stockkeeper.sign(signedEventFields(event))
  const deliver = () => productionRequest('POST', '/sync/events', stockkeeper.access, event)
  assert.equal(expect(await deliver(), 202).processingStatus, 'received')
  assert.equal(expect(await deliver(), 200).processingStatus, 'applied')
  const { rows } = await owner.query(`
    SELECT e.original, e.original_hash, d.public_key FROM server_events e
    JOIN devices d ON (d.org_id,d.id)=(e.org_id,e.device_id)
    JOIN event_processing p USING(event_id)
    JOIN physical_actions a ON (a.org_id,a.event_id)=(e.org_id,e.event_id)
    JOIN stock_movements m ON (m.org_id,m.action_id)=(a.org_id,a.action_id)
    WHERE e.org_id=$1 AND e.event_id=$2 AND e.author_id=$3 AND e.device_id=$4 AND p.status='applied'
      AND m.position_id=$5 AND m.quantity=8 AND m.kind='inventory_inbound' AND a.action_id=$6`,
  [org, event.eventId, stockkeeper.author, stockkeeper.device, event.payload.positionId, event.physicalActionId])
  assert.equal(rows.length, 1)
  const [saved] = rows
  assert.equal(saved.original, JSON.stringify(event))
  assert.deepEqual(saved.original_hash, hashSecret(canonicalJson(event)))
  assert.ok(verify('sha256', signedEventFields(JSON.parse(saved.original)),
    { key: saved.public_key, type: 'spki', format: 'der' }, Buffer.from(event.deviceSignature, 'base64')))
  return event
}
