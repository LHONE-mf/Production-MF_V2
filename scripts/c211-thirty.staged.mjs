import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { idempotentCommand } from '../server/dist/app.js'
import { hashSecret } from '../server/dist/db.js'
import { batchFacts } from '../server/dist/orders/mixing/batch-facts.js'
import { currentBatch } from '../server/dist/orders/mixing/mixing-batch.js'
import { confirmRemaining, remainingBases } from '../server/dist/orders/mixing/mixing-consumption.js'
import { registerMixingMeasurements } from '../server/dist/orders/mixing/mixing-measurements.js'
import { registerMixingClose } from '../server/dist/orders/mixing/mixing-close.js'
import { registerProductionQuality } from '../server/dist/orders/mixing/production-quality.js'

// No listener. Supply sessions, command receipts and the uncommitted version inside the fixture transaction.
export async function stagedMix(tx, fixture, batch, original, expected, handoff) {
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
        WHERE e.org_id=$1 AND e.login=$2 ORDER BY (s.device_id=$3) DESC NULLS LAST, s.device_id LIMIT 1`,
      [org, 'test-' + request.headers.role, handoff && JSON.parse(handoff.body.signedOriginal).deviceId])
      assert.ok(actor)
      return run(tx, actor)
    },
    command: idempotentCommand((purpose, input) => hashSecret(purpose + input)),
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
  async function call(role, url, payload, status = payload ? 201 : 200, key = randomUUID()) {
    const response = await app.inject({ method: payload ? 'POST' : 'GET', url, payload,
      headers: { role, 'idempotency-key': key } })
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
    if (fixture.persistConflict && process.env.T14_CLIENTS !== 'android') {
      await tx.query('SAVEPOINT before_handoff')
      await call('operator', op + '/mixing-submissions', handoff.body, 409, handoff.key)
      const { submissionConflicts: [{ conflictId, reviewHash }] } = await call('chief', op + '/measurements')
      const decision = { conflictId, reviewHash, decision: 'resolve', reason: 'Проверены исходные факты' }
      await tx.query('SAVEPOINT reviewed')
      await confirm(versionId)
      await call('chief', op + '/submission-resolutions', decision, 409)
      await tx.query('ROLLBACK TO reviewed')
      await call('chief', op + '/submission-resolutions', decision)
      assert.equal((await call('supervisor', op + '/close-review', undefined, 409)).code, 'version_stale')
      await tx.query('ROLLBACK TO before_handoff')
    }
    const receipt = await submit(refreshed.snapshot)
    const review = await call('supervisor', op + '/close-review')
    assert.deepEqual([review.versionId, review.submissionEventId], [versionId, receipt.eventId])
    const close = { versionId, submissionEventId: receipt.eventId, decision: 'close', locationId: dest,
      lotNumber: 'T12-v2', packageCode: 'T12-v2', packageKind: 'Бак' }
    if (handoff) {
      await tx.query('SAVEPOINT conflict')
      const late = (body = handoff.body) => call('operator', op + '/mixing-submissions', body, 409, handoff.key)
      const conflict = await late()
      assert.equal(conflict.status, 'conflict')
      assert.equal(conflict.eventId, handoff.key)
      assert.deepEqual(await late(), conflict)
      assert.equal((await late({ ...handoff.body, snapshot: '0'.repeat(64) })).code, 'idempotency_mismatch')
      const { rows } = await tx.query(`SELECT e.original,p.status,p.conflict_id,c.response FROM server_events e
        JOIN event_processing p USING(event_id) JOIN command_idempotency c ON c.request_id=e.event_id
        WHERE e.event_id=$1 AND e.original_hash=sha256(convert_to(e.original,'UTF8')) AND c.status_code=409`, [handoff.key])
      assert.deepEqual(rows, [{ original: handoff.body.signedOriginal, status: 'conflict', conflict_id: conflict.conflictId, response: conflict }])
      await tx.query('SAVEPOINT withdrawn')
      await tx.query('DELETE FROM employee_workshops WHERE org_id=$1 AND employee_id=$2', [org, actor.employee_id])
      await call('operator', op + '/mixing-submissions', handoff.body, 403, handoff.key)
      await tx.query('ROLLBACK TO withdrawn')
      assert.deepEqual(await late(), conflict)
      const blocked = await call('supervisor', op + '/measurements')
      assert.equal(blocked.latestSubmission.eventId, receipt.eventId)
      assert.deepEqual(blocked.submissionConflicts.map(c => c.conflictId), [conflict.conflictId])
      assert.equal((await call('supervisor', op + '/close-review', undefined, 409)).code, conflict.code)
      assert.equal((await call('supervisor', op + '/close', close, 409)).code, conflict.code)
      assert.equal((await tx.query('SELECT count(*) FROM stock_movements')).rows[0].count, before)
      await tx.query('SAVEPOINT invalid_facts')
      await confirm(startVersion, start)
      assert.equal((await call('supervisor', op + '/measurements', undefined, 409)).code, conflict.code)
      await tx.query('ROLLBACK TO invalid_facts')
      if (fixture.persistConflict) return
      await tx.query('ROLLBACK TO conflict')
    }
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
    if (!fixture.persistConflict) await tx.query('ROLLBACK TO staged')
  }
}
