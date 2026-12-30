import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, type Request } from '../orders/production-chain-scenario.js'
import type { DraftEvent } from './sync-event.js'

export async function verifyLateDelivery(db: Pool, request: Request,
  permit: { signedPermit: string; instanceId: string }, secret: Buffer,
  draft: DraftEvent, sign: (event: DraftEvent) => DraftEvent) {
  // Both timestamps precede receipt, so the future-time guard cannot mask an inclusive expiry.
  const { signedPermit: _signature, ...claims } = permit
  const issuedAt = '2025-01-01T00:00:00.000Z'
  const expiresAt = '2025-01-02T00:00:00.000Z'
  const encoded = Buffer.from(JSON.stringify({ ...claims, issuedAt, expiresAt })).toString('base64url')
  const signature = createHmac('sha256', secret).update(`${permit.instanceId}:draft-permit:${encoded}`).digest('base64url')
  const signedPermit = encoded + '.' + signature
  const delivery = { authorization: 'Bearer draft-delivery.' + signedPermit }
  const draftId = randomUUID()
  for (const [baseRevision, elapsedMillis] of [86_399_999, 86_400_000].entries()) {
    const original = sign({ ...draft, eventId: randomUUID(),
      occurredAt: new Date(Date.parse(issuedAt) + elapsedMillis).toISOString(),
      payload: { ...draft.payload, draftId, baseRevision },
      offlineProof: { ...draft.offlineProof!, signedPermit, elapsedMillis } })
    const deliver = () => request('POST', '/sync/events', delivery, original)
    assert.equal(expect(await deliver(), 202).processingStatus, 'received')
    const result = expect(await deliver(), 200)
    if (elapsedMillis < 86_400_000) assert.equal(result.processingStatus, 'applied')
    else assert.deepEqual([result.processingStatus, result.reasonCode], ['conflict', 'invalid_offline_proof'])
    assert.deepEqual(expect(await deliver(), 200), result)
    const saved = await db.query('SELECT author_id,original,received_at FROM server_events WHERE event_id=$1', [original.eventId])
    assert.equal(saved.rowCount, 1)
    assert.equal(saved.rows[0].author_id, draft.authorId)
    assert.equal(saved.rows[0].original, JSON.stringify(original))
    assert.ok(saved.rows[0].received_at.getTime() > Date.parse(expiresAt))
  }
  assert.equal((await db.query('SELECT FROM server_changes WHERE draft_id=$1', [draftId])).rowCount, 1)
}
