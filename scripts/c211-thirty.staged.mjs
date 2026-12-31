import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { hashSecret } from '../server/dist/db.js'
import { batchFacts } from '../server/dist/orders/mixing/batch-facts.js'
import { currentBatch } from '../server/dist/orders/mixing/mixing-batch.js'
import { confirmRemaining, remainingBases } from '../server/dist/orders/mixing/mixing-consumption.js'
import { registerMixingMeasurements } from '../server/dist/orders/mixing/mixing-measurements.js'
import { registerMixingClose } from '../server/dist/orders/mixing/mixing-close.js'
import { registerProductionQuality } from '../server/dist/orders/mixing/production-quality.js'

// No listener. Supply sessions, command receipts and the uncommitted version inside the fixture transaction.
export async function stagedMix(tx, fixture, batch, original, expected) {
  const { organizationId: org, dest, workshopId, order } = fixture
  const { id, startVersion, effective: { version: versionId }, transition } = batch
  const { operationId } = transition
  const op = '/operations/' + operationId
  await tx.query('SAVEPOINT staged')
  const app = Fastify()
  const access = {
    fail(statusCode, code, message) { throw Object.assign(new Error(message), { statusCode, code }) },
    async withAccess(request, mode, requirement, run) {
      const { rows: [actor] } = await tx.query(`SELECT e.org_id,e.id AS employee_id,e.role,s.device_id,
        e.access_revision FROM employees e JOIN sessions s ON (s.org_id,s.employee_id)=(e.org_id,e.id)
        WHERE e.org_id=$1 AND e.login=$2 ORDER BY s.device_id NULLS LAST LIMIT 1`, [org, 'test-' + request.headers.role])
      assert.ok(actor)
      return run(tx, actor)
    },
    async command(client, request, organization, scope, kind, input, run) {
      const result = await run()
      await client.query(`INSERT INTO command_idempotency
        (org_id,actor_scope,operation,request_id,request_fingerprint,status_code,response)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [organization, scope, kind, request.headers['idempotency-key'],
        hashSecret(JSON.stringify(input)), result.status, result.body])
      return result
    },
  }
  async function load(client, actor, operation, fail) {
    const start = await currentBatch(client, actor, operation, fail)
    assert.equal(start.id, id)
    const staged = { ...start, transition, effective: batch.effective }
    return { batch: staged, ...await batchFacts(client, org, operation, staged) }
  }
  registerMixingMeasurements(app, access, load)
  registerMixingClose(app, access, load)
  registerProductionQuality(app, access, load)
  async function call(role, url, payload, status = payload ? 201 : 200) {
    const response = await app.inject({ method: payload ? 'POST' : 'GET', url, payload,
      headers: { role, 'idempotency-key': randomUUID() } })
    assert.equal(response.statusCode, status, url + ' ' + response.body)
    return response.json()
  }
  try {
    const bases = await remainingBases(tx, org, operationId, startVersion, access.fail, transition)
    assert.deepEqual(bases, expected.coverage)
    const [draw] = bases.sources
    const actor = await access.withAccess({ headers: { role: 'operator' } }, 'write', 'active', (_, actor) => actor)
    const confirm = (version, context = batch) => confirmRemaining(tx, actor, operationId, context, {
      headers: { 'idempotency-key': randomUUID() },
      body: { versionId: version, consumptionEventId: draw.eventId, handlingUnitId: draw.handlingUnitId,
        unit: draw.unit, actualRemaining: draw.remainingObserved, remeasured: false, occurredAt: transition.effectiveAt },
    }, access.command, access.fail)
    await assert.rejects(confirm(startVersion), { code: 'version_stale' })
    const before = (await tx.query('SELECT count(*) FROM stock_movements')).rows[0].count
    await tx.query('SAVEPOINT delayed')
    const start = await currentBatch(tx, actor, operationId, access.fail)
    await confirm(startVersion, start)
    await assert.rejects(remainingBases(tx, org, operationId, startVersion, access.fail, transition), { code: 'version_stale' })
    await call('supervisor', op + '/measurements', undefined, 409)
    await tx.query('ROLLBACK TO delayed')
    const confirmation = await confirm(versionId)
    const journal = await call('supervisor', op + '/measurements')
    assert.deepEqual([journal.versionId, journal.requirementsVersionId], [startVersion, versionId])
    assert.deepEqual(journal.consumptionReview, { missingConsumptionItemIds: [],
      latestDraws: [{ consumptionEventId: draw.eventId, remainingConfirmed: true }] })
    assert.equal(journal.balance.chargedMg, bases.chargedMg)
    const refreshed = await batchFacts(tx, org, operationId, batch)
    assert.equal(refreshed.verified, true)
    assert.deepEqual(await remainingBases(tx, org, operationId, startVersion, access.fail, transition), refreshed.coverage)
    assert.deepEqual(refreshed.coverage.confirmations, [...bases.confirmations, confirmation.body.eventId].sort())
    assert.notEqual(expected.snapshot, refreshed.snapshot)
    const submit = (snapshot, status) => call('operator', op + '/mixing-submissions',
      { versionId, startAuthorizationId: id, snapshot }, status)
    assert.equal((await submit(original.snapshot, 409)).code, 'version_stale')
    if (original.current) {
      await call('supervisor', op + '/close-review', undefined, 409)
      assert.equal((await submit(refreshed.snapshot, 409)).code, 'version_stale')
      return
    }
    assert.equal((await submit(expected.snapshot, 409)).code, 'version_stale')
    const receipt = await submit(refreshed.snapshot)
    const review = await call('supervisor', op + '/close-review')
    assert.deepEqual([review.versionId, review.submissionEventId], [versionId, receipt.eventId])
    const close = { versionId, submissionEventId: receipt.eventId, decision: 'close', locationId: dest,
      lotNumber: 'T12-v2', packageCode: 'T12-v2', packageKind: 'Бак' }
    await call('supervisor', op + '/close', { ...close, versionId: startVersion }, 409)
    const result = await call('supervisor', op + '/close', close)
    const [mix] = await call('chief', order + '/versions/' + startVersion + '/closed-mixes')
    assert.deepEqual([mix.versionId, mix.requirementsVersionId, mix.transition], [startVersion, versionId, transition])
    assert.deepEqual(mix.measurements, expected.journal.measurements)
    assert.equal(mix.outputLotId, result.outputLotId)
    await tx.query(`INSERT INTO employee_workshops(org_id,employee_id,workshop_id)
      SELECT org_id,id,$2 FROM employees WHERE org_id=$1 AND role='qa' ON CONFLICT DO NOTHING`, [org, workshopId])
    const { outputs: [output] } = await call('qa', '/production-quality')
    assert.equal(output.source.versionId, versionId)
    assert.equal(output.checks[0].measurementId, expected.journal.latestMeasurementIds.density)
    const decision = { ...output.source, reason: 'T12', conclusion: 'positive' }
    await call('qa', op + '/production-quality', { ...decision, versionId: startVersion }, 409)
    await call('qa', op + '/production-quality', decision)
    assert.equal(Number((await tx.query('SELECT count(*) FROM stock_movements')).rows[0].count), Number(before) + 1)
    console.log('T12 rollback handoff, archive, QC', transition.field, result.outputLotId)
  } finally {
    await app.close()
    await tx.query('ROLLBACK TO staged')
  }
}
