import { execFileSync } from 'node:child_process'
import { canonicalJson, connect } from '../server/dist/db.js'
import { buildApp } from '../server/dist/app.js'
import { currentBatch } from '../server/dist/orders/mixing/mixing-batch.js'
import { stagedMix } from './c211-thirty.staged.mjs'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { batchFacts } from '../server/dist/orders/mixing/batch-facts.js'
import { recordReading } from '../server/dist/orders/mixing/mixing-measurements.js'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { WebSocket } from 'ws'
import { chromium } from 'playwright-core'

const root = '/production-orders'
const cards = root + '/tech-cards'
const reason = 'Требования следующего замеса'
const requirement = 'Только для новой версии'

async function facts(db) {
  return (await db.query(`SELECT
    (SELECT jsonb_agg(e ORDER BY event_id) FROM server_events e WHERE kind <> 'draft_saved') AS originals,
    (SELECT jsonb_agg(m ORDER BY id) FROM measurements m) AS readings,
    (SELECT jsonb_agg(s ORDER BY id) FROM start_authorizations s) AS starts,
    (SELECT jsonb_agg(r ORDER BY id) FROM reservations r) AS reserves,
    (SELECT jsonb_agg(m ORDER BY id) FROM stock_movements m) AS ledger,
    (SELECT jsonb_agg(p ORDER BY id) FROM stock_positions p) AS positions`)).rows[0]
}

export async function publishNext({ db, get, send, chief, tech, master, operator, order, cardId, requirements, draw }) {
  const { operationId, versionId } = draw
  const before = await facts(db)
  assert.equal(before.starts.length, 1)
  assert.equal(before.starts[0].order_version_id, versionId)
  assert.ok(before.starts[0].used_at)
  const current = await get(chief, order)
  const [basis] = current.versions
  const scope = async () => (await get(operator, '/sync/critical')).changes[0].data
  const access = await scope()
  assert.deepEqual(access.assignmentIds, [operationId])
  const versions = cards + '/' + cardId + '/versions'
  const edit = { baseVersionId: basis.cardVersionId, reason, requirements: structuredClone(requirements) }
  edit.requirements.operations[0].requirements = requirement
  const initial = await get(tech, cards)
  const draft = await send(tech, versions, edit, 200)
  assert.equal(draft.status, 'draft')
  const shared = await get(chief, cards)
  assert.equal(shared.cards[0].defaultPublishedVersionId, basis.cardVersionId)
  assert.equal(shared.cards[0].headVersionId, draft.versionId)
  const decision = versions + '/' + draft.versionId + '/decision'
  for (const actor of [master, operator]) {
    await get(actor, cards, 403)
    await send(actor, decision, { action: 'publish', reason }, 403)
  }
  const { title, description, plan } = basis.snapshot
  const change = { title, description, plan, reason, baseVersionId: versionId, replacementCard: { cardId, versionId: draft.versionId } }
  assert.equal((await send(chief, order + '/versions', change, 409)).code, 'version_stale')
  const key = randomUUID()
  const stale = () => send(chief, versions, edit, 409, 'POST', key)
  const conflict = await stale()
  assert.equal(conflict.code, 'version_stale')
  assert.deepEqual(await stale(), conflict)
  await send(chief, decision, { action: 'publish', reason }, 204)
  const latest = await get(tech, cards)
  assert.equal(latest.scopeRevision, initial.scopeRevision)
  const [card] = latest.cards
  assert.equal(card.defaultPublishedVersionId, draft.versionId)
  assert.deepEqual(card.versions.map(v => [v.versionId, v.status]), [
    [conflict.versionId, 'proposal'], [draft.versionId, 'published'], [basis.cardVersionId, 'published']])
  assert.deepEqual(card.versions[2], initial.cards[0].versions[0])
  assert.equal(card.versions[1].baseVersionId, basis.cardVersionId)
  assert.equal(card.versions[1].authorId, current.decisions.find(d => d.action === 'approve').authorId)
  assert.equal(card.versions[1].decisions[0].authorId, current.createdBy)
  for (const actor of [chief, tech]) {
    const blocked = await send(actor, order + '/versions', actor === chief ? { ...change, cardDraft: true } : change, 409)
    assert.equal(blocked.code, 'invalid_request')
    assert.match(blocked.message, /подтверждения оператора/)
  }
  assert.deepEqual((await get(chief, cards)).cards, latest.cards)
  assert.deepEqual(await get(tech, order), current)
  assert.deepEqual(await scope(), access)
  assert.deepEqual(await facts(db), before)
  console.log('T12 active', versionId, 'TK', basis.cardVersionId, '→', draft.versionId, 'scope', access.scopeRevision)
  return { current, change }
}

function signedHandoff(sign, deviceId, authorId, operationId, context) {
  const key = randomUUID()
  const signedOriginal = canonicalJson(sign({ ...context, type: 'mixing_submission', eventId: key, authorId,
    operationId, deviceId, occurredAt: new Date().toISOString() }))
  return { key, body: { ...context, signedOriginal } }
}

// Exercise the same writer and journal in an uncommitted transaction. No application event exists.
async function versionedFacts(fixture, order, diff, reading, handedOff = false) {
  const { db, organizationId: org, draw } = fixture
  const before = await facts(db)
  const { operationId, versionId: startVersion, startAuthorizationId: id } = draw
  const { proposalId: version, field } = diff
  const { requirements } = order.versions.find(v => v.versionId === version).snapshot.plan
  const tx = await db.connect()
  const fail = (_, code) => assert.fail(code)
  try {
    await tx.query('BEGIN')
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [org])
    const { rows: [actor] } = await tx.query(`
      SELECT org_id, author_id AS employee_id, device_id, scope_revision AS access_revision
      FROM measurements JOIN server_events USING(org_id,event_id) WHERE id=$1`, [reading.measurementId])
    const start = { id, startVersion, closed: false }
    const base = { version: startVersion, requirements: order.versions.at(-1).snapshot.plan.requirements }
    const original = await batchFacts(tx, org, operationId, { ...start, effective: base })
    const handoff = signedHandoff(fixture.sign, actor.device_id, actor.employee_id, operationId,
      { versionId: startVersion, startAuthorizationId: id, snapshot: original.snapshot })
    const { rows: [{ at: effectiveAt }] } = await tx.query('SELECT to_jsonb(clock_timestamp()) AS at')
    const transition = { field, nextStage: diff.nextStage, viscosity: diff.viscosity, operationId, baseVersionId: startVersion,
      proposalId: version, startAuthorizationId: diff.projection.startAuthorizationId, eventId: randomUUID(), effectiveAt }
    const batch = { ...start, effective: { version, requirements }, transition }
    const read = (changes = {}) => batchFacts(tx, org, operationId, { ...batch, ...changes })
    assert.equal((await read({ transition: undefined })).verified, false)
    assert.equal((await read({ transition: { ...transition, startAuthorizationId: randomUUID() } })).verified, false)
    if (diff.viscosity) {
      const stale = { ...batch.transition, viscosity: { ...diff.viscosity, correctionId: null } }
      assert.equal((await read({ transition: stale })).verified, false)
    }
    const altered = structuredClone(requirements)
    altered.mixOutputs[0].qcRequired = false
    assert.equal((await read({ effective: { version, requirements: altered } })).verified, false)
    assert.equal((await read({ transition: { ...transition, effectiveAt: undefined } })).verified, false)
    const prior = await read()
    assert.equal(prior.verified, true)
    assert.equal(original.current, handedOff)
    assert.equal(prior.current, false)
    assert.notEqual(prior.snapshot, original.snapshot)
    assert.notEqual(prior.snapshot, (await read({ transition: { ...transition, eventId: randomUUID() } })).snapshot)
    assert.deepEqual(prior.readings, diff.viscosity ? [{ ...diff.viscosity, versionId: startVersion }] : [])
    assert.equal(prior.journal.missingMixingIndicators.includes('viscosity'), field === 'viscosityTarget')
    assert.ok(prior.journal.measurements.every(m => m.versionId === startVersion))
    const input = { startAuthorizationId: id, versionId: version, measurementId: randomUUID(),
      occurredAt: effectiveAt,
      mixingIndicator: 'viscosity', parameter: reading.parameter, unit: reading.unit, value: '2', sampleContext: {} }
    const record = changes => recordReading(tx, actor, operationId, batch, { ...input, ...changes }, fail)
    const { rows: [{ earlier }] } = await tx.query("SELECT to_jsonb($1::timestamptz-interval '1 microsecond') AS earlier", [effectiveAt])
    await assert.rejects(record({ occurredAt: earlier }), /invalid_request/)
    await tx.query('SAVEPOINT late')
    await recordReading(tx, actor, operationId, { ...start, effective: base },
      { ...input, occurredAt: earlier, versionId: startVersion }, fail)
    assert.equal((await read()).verified, false)
    await tx.query('ROLLBACK TO late')
    await assert.rejects(record({ versionId: startVersion }), /version_stale/)
    await assert.rejects(record({ unit: 'kg' }), /invalid_request/)
    for (const { field: parameter, unit, mixingIndicator } of requirements.targets) {
      if (mixingIndicator !== 'viscosity') await record({ measurementId: randomUUID(), parameter, unit, mixingIndicator, sampleContext: { method: 'Тест' } })
    }
    const mass = randomUUID()
    await record({ measurementId: mass, parameter: 'Масса суспензии', unit: 'kg', value: '18',
      measurementPurpose: 'suspension_mass', mixingIndicator: undefined })
    const prepared = await read()
    assert.deepEqual(prepared.journal.missingMixingIndicators, diff.viscosity ? [] : ['viscosity'])
    assert.equal(prepared.journal.suspensionMassMeasurementId, mass)
    assert.deepEqual(prepared.readings.filter(r => r.versionId === startVersion), prior.readings)
    if (diff.viscosity) await stagedMix(tx, fixture, batch, original, prepared)
    const { body } = await record({})
    const mixed = await read()
    assert.equal(mixed.verified, true)
    assert.notEqual(mixed.snapshot, prior.snapshot)
    assert.deepEqual(mixed.journal.missingMixingIndicators, [])
    assert.equal(mixed.readings.length, 5)
    assert.ok(mixed.readings.every(r => r.versionId === version))
    assert.equal(mixed.journal.latestMeasurementIds.viscosity, input.measurementId)
    assert.deepEqual(mixed.coverage, original.coverage)
    if (!diff.viscosity) await stagedMix(tx, fixture, batch, original, mixed, handoff)
    if (fixture.persistConflict) {
      await tx.query('COMMIT')
      return { batch, second: signedHandoff(fixture.sign, actor.device_id, actor.employee_id, operationId,
        { versionId: startVersion, startAuthorizationId: id, snapshot: original.snapshot }) }
    }
    const latest = randomUUID()
    await record({ measurementId: latest, occurredAt: (await tx.query('SELECT clock_timestamp()::text AS at')).rows[0].at })
    assert.equal((await read()).journal.latestMeasurementIds.viscosity, latest)
    const { rows: [saved] } = await tx.query(`SELECT original::jsonb AS doc FROM server_events
      WHERE event_id=$1 AND original_hash=sha256(convert_to(original,'UTF8'))`, [body.eventId])
    assert.deepEqual([saved.doc.authorId, saved.doc.deviceId, saved.doc.payload.versionId,
      saved.doc.payload.operationId, saved.doc.payload.startAuthorizationId],
    [actor.employee_id, actor.device_id, version, operationId, id])
    assert.equal((await read({ effective: base, transition: undefined })).verified, false)
  } finally {
    await tx.query('ROLLBACK')
    tx.release()
  }
  assert.deepEqual(await facts(db), before)
}

const applicability = { kind: 'planned', continuation: 'current_cycle', reason: 'Режим замеса сохраняется' }

async function checkProposals(fixture, journal, nextOrder) {
  const { db, owner, order, draw, get, send, chief, tech, operator, master, workshopId, organizationId } = fixture
  const { operationId, versionId } = draw
  const path = order + '/mix-proposals'
  const edit = { operationId, baseVersionId: versionId, headVersionId: versionId,
    reason: 'Порядок контроля', nextInstruction: 'Записать результат контроля' }
  const before = await facts(db)
  for (const actor of [master, operator]) await send(actor, path, edit, 403)
  await send(tech, path, { ...edit, operationId: randomUUID() }, 409)
  await send(tech, path, { ...edit, baseVersionId: randomUUID() }, 409)
  await send(tech, path, { ...edit, viscosityTarget: '2' }, 400)
  await send(tech, path, { ...edit, mass: '22' }, 400)
  const key = randomUUID()
  const propose = actor => send(actor, path, edit, 200, 'POST', key)
  await assert.rejects(propose({ ...tech, 'x-test-drop': '1' }), { code: 'ECONNRESET' })
  const first = await propose(tech)
  assert.deepEqual(await propose(tech), first)
  await send(tech, path, { ...edit, reason: 'Иная причина' }, 409, 'POST', key)
  const preview = path + '/' + first.proposalId
  for (const actor of [master, operator, tech]) await get(actor, preview, 403)
  await get({ cookie: chief.cookie }, preview, 403)
  const projection = { startVersionId: versionId, startAuthorizationId: draw.startAuthorizationId,
    requirementsVersionId: versionId, missingIfApplied: [] }
  const reading = journal.measurements.find(m => m.mixingIndicator === 'viscosity')
  assert.deepEqual(await get(chief, preview), { projection, operationId, baseVersionId: versionId, proposalId: first.proposalId,
    nextStage: 'Контроль результата', field: 'nextInstruction', before: 'Учебное', after: edit.nextInstruction,
    viscosity: { measurementId: reading.measurementId, correctionId: reading.corrections[0].correctionId } })
  const setStatus = status => owner.query(`UPDATE event_processing SET status=$2
    WHERE event_id=(SELECT event_id FROM measurements WHERE id=$1)`, [reading.measurementId, status])
  await setStatus('received')
  try {
    const incomplete = await get(chief, preview)
    assert.equal(incomplete.viscosity, null)
    assert.deepEqual(incomplete.projection.missingIfApplied, ['viscosity'])
  } finally {
    await setStatus('applied')
  }
  await send(tech, order + '/decision', { action: 'approve', baseVersionId: first.proposalId, reason }, 409)
  await send(tech, path, edit, 409)
  const ackPath = '/operations/' + operationId + '/version-acknowledgements'
  await get(operator, ackPath, 409)
  const decision = preview + '/decision'
  const input = { applicability, baseVersionId: versionId, operationId, action: 'approve', reason: 'Порядок проверен' }
  const force = { ...input, action: 'force_approve', reason: 'Срочная проверка цели' }
  for (const invalid of [undefined, {}, { ...applicability, kind: 'critical' }, { ...applicability, kind: 'noncritical' },
    { ...applicability, continuation: undefined }, { ...applicability, reason: '  ' }, { ...applicability, kind: undefined }]) {
    await send(tech, decision, { ...input, applicability: invalid }, 400)
    await send(chief, decision, { ...force, applicability: invalid }, 400)
  }
  for (const actor of [chief, master, operator]) await send(actor, decision, input, 403)
  await send(tech, decision, force, 403)
  await send({ cookie: chief.cookie }, decision, force, 403)
  await send(chief, decision, { ...force, reason: '  ' }, 400)
  await send(tech, decision, { ...input, operationId: randomUUID() }, 409)
  await send(tech, decision, { ...input, baseVersionId: randomUUID() }, 409)
  await send(tech, decision, { ...input, action: 'return' }, 400)
  await send(tech, decision, { ...input, authorId: randomUUID() }, 400)
  const employee = draw.authorId
  await owner.query("UPDATE employees SET role='supervisor' WHERE id=$1", [employee])
  await send(tech, decision, input, 409)
  await owner.query("UPDATE employees SET role='operator', blocked_at=now() WHERE id=$1", [employee])
  await send(tech, decision, input, 409)
  await owner.query('UPDATE employees SET blocked_at=NULL WHERE id=$1', [employee])
  await owner.query('DELETE FROM employee_workshops WHERE employee_id=$1', [employee])
  await send(tech, decision, input, 409)
  await owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [organizationId, employee, workshopId])
  const replacement = await owner.query(`UPDATE operation_assignments SET employee_id=
    (SELECT id FROM employees WHERE org_id=$1 AND login='test-teammate')
    WHERE operation_id=$2 AND employee_id=$3`, [organizationId, operationId, employee])
  assert.equal(replacement.rowCount, 1)
  await get(chief, preview, 409)
  await send(tech, decision, input, 409)
  await owner.query('UPDATE operation_assignments SET employee_id=$1 WHERE operation_id=$2', [employee, operationId])
  await owner.query(`INSERT INTO operation_assignments(org_id,order_id,order_version_id,operation_id,employee_id,author_id,revision)
    SELECT org_id,order_id,order_version_id,operation_id,employee_id,author_id,revision+1
    FROM current_operation_assignments WHERE operation_id=$1`, [operationId])
  await send(tech, decision, input, 409)
  await owner.query('DELETE FROM operation_assignments WHERE operation_id=$1 AND revision>1', [operationId])
  const keys = [randomUUID(), randomUUID()]
  const attempts = await Promise.allSettled(keys.map(key =>
    send({ ...tech, 'x-test-drop': '1' }, decision, input, [200, 409], 'POST', key)))
  const winner = attempts.findIndex(r => r.status === 'rejected' && r.reason.code === 'ECONNRESET')
  assert.notEqual(winner, -1)
  assert.equal(attempts[1 - winner].value.code, 'version_stale')
  const approvalKey = keys[winner]
  const approve = actor => send(actor, decision, input, 200, 'POST', approvalKey)
  const approved = await approve(tech)
  assert.deepEqual(approved, await get(chief, order))
  const entry = approved.decisions.at(-1)
  assert.deepEqual([entry.versionId, entry.action, entry.authorId, entry.reason],
    [first.proposalId, input.action, approved.versions[0].authorId, input.reason])
  assert.ok(Number.isFinite(Date.parse(entry.at)))
  await owner.query("UPDATE employees SET role='supervisor' WHERE id=$1", [entry.authorId])
  await send(tech, decision, input, 403, 'POST', approvalKey)
  await owner.query("UPDATE employees SET role='technologist' WHERE id=$1", [entry.authorId])
  await send(tech, decision, { ...input, reason }, 409, 'POST', approvalKey)
  await send(chief, decision, force, 409)
  for (const actor of [master, tech, chief]) await get(actor, ackPath, 403)
  const evidence = await get(operator, ackPath)
  assert.deepEqual(evidence.decision.applicability, applicability)
  assert.deepEqual(entry.applicability, applicability)
  assert.deepEqual(evidence.diff, await get(chief, preview))
  await versionedFacts(fixture, approved, evidence.diff, reading)
  assert.equal(evidence.applied, false)
  assert.ok(evidence.facts.some(f => f.correctionId === evidence.diff.viscosity.correctionId))
  const sign = async (data, changes = {}) => {
    const clock = await send(operator, '/auth/offline-permit', { bootMarker: '1' }, 200)
    return fixture.sign({ envelopeVersion: 1, type: 'operation_version_acknowledged', eventId: randomUUID(),
      authorId: clock.authorId, deviceId: clock.deviceId, versionId, startAuthorizationId: draw.startAuthorizationId,
      occurredAt: clock.issuedAt, dependencies: [], files: [], offlineProof: { anchorId: clock.permitId,
        signedPermit: clock.signedPermit, elapsedMillis: 0, bootMarker: '1' },
      payload: { operationId, versionId: data.diff.proposalId, reason, completed: 'Измерены четыре показателя и масса', evidence: data },
      ...changes })
  }
  const submit = (body, status, actor = operator) => send(actor, ackPath, body, status, 'POST', body.eventId)
  const outsider = await fixture.otherShift()
  await get(outsider.a, ackPath, 403)
  const stale = await sign(evidence)
  await submit(stale, 403, outsider.a)
  await owner.query(`UPDATE operation_assignments SET employee_id=
    (SELECT id FROM employees WHERE org_id=$1 AND login='test-teammate') WHERE operation_id=$2`, [organizationId, operationId])
  await submit(stale, 403)
  await owner.query('UPDATE operation_assignments SET employee_id=$1 WHERE operation_id=$2', [employee, operationId])
  await submit({ ...stale, occurredAt: new Date(0).toISOString() }, 403)
  await submit({ ...stale, payload: { ...stale.payload, reason: 'Подмена' } }, 403)
  await submit(await sign(evidence, { versionId: first.proposalId }), 409)
  const legacy = structuredClone(evidence)
  delete legacy.decision.applicability
  await submit(await sign(legacy), 409)
  await submit(await sign({ ...evidence, facts: [] }), 409)
  await submit(stale, 403, master)
  await owner.query('UPDATE operation_assignments SET revision=2 WHERE operation_id=$1', [operationId])
  await submit(stale, 403)
  await owner.query('UPDATE operation_assignments SET revision=1 WHERE operation_id=$1', [operationId])
  await owner.query("UPDATE employees SET role='supervisor' WHERE id=$1", [employee])
  await submit(stale, 403)
  await owner.query("UPDATE employees SET role='operator' WHERE id=$1", [employee])
  await submit(stale, 403)
  const staleProposal = await sign(evidence)
  const upperAck = () => sign(evidence, { eventId: randomUUID().toUpperCase() })
  const attemptsAck = [await upperAck(), await upperAck()]
  const outcomes = await Promise.allSettled(attemptsAck.map(body => submit(body, [200, 409], { ...operator, 'x-test-drop': '1' })))
  const won = outcomes.findIndex(r => r.reason?.code === 'ECONNRESET')
  assert.notEqual(won, -1)
  assert.equal(outcomes[1 - won].value.code, 'version_stale')
  const originalAck = attemptsAck[won]
  const receipt = await submit(originalAck, 200)
  assert.equal(receipt.eventId, originalAck.eventId)
  assert.equal(receipt.applied, false)
  assert.equal(receipt.originalHash, createHash('sha256').update(JSON.stringify(originalAck)).digest('hex'))
  assert.deepEqual(await submit(originalAck, 200), receipt)
  await submit({ ...originalAck, payload: { ...originalAck.payload, completed: 'Другое' } }, 409)
  // The replay key alone cannot attest to a damaged receipt.
  const replaceReceipt = body => owner.query(
    'UPDATE command_idempotency SET response=$2 WHERE request_id=$1 AND operation=$3',
    [originalAck.eventId, body, originalAck.type])
  for (const change of [{ deviceId: randomUUID() }, { receivedAt: new Date(0).toISOString() }, { applied: true }]) {
    await replaceReceipt({ ...receipt, ...change })
    try {
      assert.equal((await submit(originalAck, 409)).code, 'idempotency_mismatch')
    } finally { await replaceReceipt(receipt) }
  }
  assert.deepEqual(await submit(originalAck, 200), receipt)
  const hold = randomUUID()
  await owner.query("INSERT INTO quality_holds (org_id,id,position_id,reason) VALUES ($1,$2,$3,'isolation')",
    [organizationId, hold, draw.positionId])
  try {
    assert.equal((await get(operator, ackPath, 409)).code, 'quality_restricted')
    assert.equal((await submit(staleProposal, 409)).code, 'quality_restricted')
    assert.deepEqual(await submit(originalAck, 200), receipt)
  } finally {
    await owner.query('DELETE FROM quality_holds WHERE id=$1', [hold])
  }
  const update = { ...edit, headVersionId: first.proposalId, nextInstruction: undefined, viscosityTarget: '2' }
  const race = await Promise.all([chief, tech].map(actor => send(actor, path, update, [200, 409])))
  const second = race.find(r => r.proposalId)
  assert.equal(race.filter(r => r.code === 'version_stale').length, 1)
  await get(chief, preview, 409)
  await submit(staleProposal, 409)
  await get(operator, ackPath, 409)
  assert.deepEqual(await submit(originalAck, 200), receipt)
  const latest = path + '/' + second.proposalId
  const result = await get(chief, latest)
  assert.deepEqual(result.projection, { ...projection, missingIfApplied: ['viscosity'] })
  assert.deepEqual([result.field, result.before, result.after, result.viscosity], ['viscosityTarget', '1', '2', null])
  await send(tech, decision, input, 409)
  assert.deepEqual(await approve(tech), approved)
  const errors = order + '/mix-errors'
  const issue = { operationId, versionId, severity: 'noncritical', reason: 'Ошибка цели вязкости' }
  for (const actor of [master, operator]) await send(actor, errors, issue, 403)
  await send(outsider.chief, errors, issue, 404)
  await send(tech, errors, { ...issue, reason: '  ' }, 400)
  const reportKey = randomUUID()
  const report = actor => send(actor, errors, issue, 200, 'POST', reportKey)
  const boundary = await owner.connect()
  try {
    await boundary.query('BEGIN')
    await boundary.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [organizationId])
    const dropped = assert.rejects(report({ ...tech, 'x-test-drop': '1' }), { code: 'ECONNRESET' })
    await waitForLock(boundary, 1)
    const work = send(operator, '/operations/' + operationId + '/measurements', {
      versionId, startAuthorizationId: draw.startAuthorizationId, occurredAt: new Date().toISOString(),
      measurementId: randomUUID(), parameter: 'Температура', value: '21', unit: '°C', sampleContext: {},
    }, 409)
    await waitForLock(boundary, 2)
    await boundary.query('COMMIT')
    await dropped
    assert.equal((await work).code, 'quality_restricted')
  } finally { boundary.release(true) }
  const warnings = async (actor, permitted) => {
    const data = (await get(actor, '/sync/critical')).changes[0].data
    assert.deepEqual(data.mixErrors, [{ operationId, orderId: order.split('/').at(-1), severity: 'noncritical', permitted }])
  }
  await warnings(operator, false)
  await warnings(master, false)
  assert.deepEqual((await get(outsider.a, '/sync/critical')).changes[0].data.mixErrors, [])
  const reported = await report(tech)
  assert.deepEqual(await report(tech), reported)
  assert.equal(reported.versionError.permitted, false)
  assert.equal(reported.versionError.startId, draw.startAuthorizationId)
  assert.equal((await get(operator, ackPath, 409)).code, 'quality_restricted')
  assert.equal((await get(operator, '/operations/' + operationId + '/critical-start', 409)).code, 'quality_restricted')
  await send(chief, latest + '/decision', force, 409)
  force.applicability = { ...applicability, kind: 'noncritical', errorId: reported.versionError.id }
  let observing
  if (process.env.T14_CLIENTS === 'android') {
    const phase = await androidAck(fixture, null)
    const connected = once(fixture.server, 'upgrade', { signal: AbortSignal.timeout(40000) })
    observing = phase('observe')
    await Promise.race([connected, observing.then(() => assert.fail('Missing WSS connection'))])
  }
  const [active] = await Promise.all([
    browserOrders(fixture, await get(chief, order), nextOrder, undefined, { latest, force }), observing,
  ])
  assert.equal(active.versionError.permitted, true)
  await warnings(operator, true)
  await warnings(master, true)
  const queue = await get(operator, '/operations?workshopId=' + workshopId)
  assert.deepEqual(queue.find(row => row.operationId === operationId).versionError, { severity: 'noncritical', permitted: true, started: true })
  assert.equal((await get(operator, '/operations/' + operationId + '/critical-start', 409)).code, 'quality_restricted')
  await owner.query("INSERT INTO quality_holds (org_id,id,position_id,reason) VALUES ($1,$2,$3,'isolation')",
    [organizationId, hold, draw.positionId])
  try {
    assert.equal((await get(operator, ackPath, 409)).code, 'quality_restricted')
    assert.deepEqual(await submit(originalAck, 200), receipt)
  } finally { await owner.query('DELETE FROM quality_holds WHERE id=$1', [hold]) }
  assert.deepEqual(await report(tech), reported)
  assert.deepEqual(await get(chief, order), active)
  assert.deepEqual(active.decisions.slice(0, -1), approved.decisions)
  const forced = active.decisions.at(-1)
  assert.deepEqual([forced.versionId, forced.action, forced.authorId, forced.reason],
    [second.proposalId, force.action, active.createdBy, force.reason])
  assert.equal(active.decisions.filter(d => d.versionId === first.proposalId).length, 1)
  assert.deepEqual(await get(chief, latest), result)
  assert.deepEqual([active.currentVersionId, active.approvedVersionId], [versionId, versionId])
  assert.deepEqual(active.versions.map(v => [v.versionId, v.proposal]),
    [[second.proposalId, true], [first.proposalId, true], [versionId, false]])
  const after = await facts(db)
  assert.equal(after.originals.length, before.originals.length + 1)
  after.originals = after.originals.filter(e => e.event_id !== originalAck.eventId.toLowerCase())
  assert.deepEqual(after, before)
  const target = await get(operator, ackPath)
  assert.deepEqual(target.diff, result)
  await versionedFacts(fixture, active, result, reading)
  // Negative integrity check only. Both altered plans still differ in exactly one allowed field.
  for (const version of [active.versions[0], active.versions.at(-1)]) {
    const changed = structuredClone(version.snapshot)
    changed.plan.requirements.targets.find(t => t.mixingIndicator === 'viscosity').value = '3'
    const replace = snapshot => owner.query('UPDATE production_order_versions SET snapshot=$1 WHERE id=$2',
      [snapshot, version.versionId])
    try {
      await replace(changed)
      await get(operator, ackPath, 409)
    } finally {
      await replace(version.snapshot)
    }
  }
  assert.deepEqual(await get(operator, ackPath), target)
  const pending = await sign(target)
  const application = await sign(target, { type: 'operation_version_apply' })
  // Fork the existing synthetic route before handoff. Only this disposable copy commits the conflict.
  const env = { ...process.env, PGHOST: fixture.state, PGUSER: 'fixture' }
  const dump = fixture.state + '/before.dump'
  execFileSync('pg_dump', ['-Fc', 'postgres', '-f', dump], { env })
  execFileSync('createdb', ['late'], { env })
  execFileSync('pg_restore', ['--exit-on-error', '-d', 'late', dump], { env })
  execFileSync('createdb', ['-T', 'late', 'applied'], { env })
  await applyCopy(fixture, active, pending, application, ackPath, outsider.chief)
  execFileSync('createdb', ['-T', 'late', 'disputed'], { env })
  if (process.env.T14_CLIENTS === 'web') await disputedDraw(fixture, pending, ackPath, active, outsider.a)
  else await androidStop(fixture, active)
  const copy = connect('postgres://mf_thirty@localhost/late?host=' + fixture.state)
  try {
    const fork = { ...fixture, db: copy, persistConflict: true }
    if (process.env.T14_CLIENTS === 'android') await versionedFacts(fork, active, result, reading)
    else await resolveCopy(fork, active, result, reading, pending, ackPath, outsider.chief)
  } finally { await copy.end() }
  const unchanged = await facts(db)
  for (const change of ["max_quantity=max_quantity+1", "used_at=used_at+interval '1 microsecond'"]) {
    const { rows: [start] } = await owner.query(
      'SELECT max_quantity::text,used_at::text FROM start_authorizations WHERE id=$1', [draw.startAuthorizationId])
    await owner.query('UPDATE start_authorizations SET ' + change + ' WHERE id=$1', [draw.startAuthorizationId])
    try {
      await get(operator, ackPath, 409)
      await submit(pending, 409)
      assert.deepEqual(await submit(originalAck, 200), receipt)
    } finally {
      await owner.query('UPDATE start_authorizations SET max_quantity=$2,used_at=$3 WHERE id=$1',
        [draw.startAuthorizationId, start.max_quantity, start.used_at])
    }
  }
  await owner.query('UPDATE reservations SET remaining=1 WHERE id=$1 AND remaining=0', [draw.reservationId])
  try {
    assert.equal((await submit(pending, 409)).code, 'quality_restricted')
  } finally {
    await owner.query('UPDATE reservations SET remaining=0 WHERE id=$1', [draw.reservationId])
  }
  assert.deepEqual(await facts(db), unchanged)
  await setStatus('received')
  await submit(pending, 409)
  await setStatus('applied')
  const damage = hash => owner.query('UPDATE server_events SET original_hash=$2 WHERE event_id=$1', [draw.eventId, hash])
  const source = before.originals.find(e => e.event_id === draw.eventId)
  await damage(Buffer.alloc(32))
  await submit(application, 409)
  await submit(pending, 409)
  await damage(source.original_hash)
  // Reject a broken restore here, before a competing observation can change the evidence.
  assert.deepEqual(await get(operator, ackPath), target)
  const extra = { measurementId: randomUUID(), parameter: 'Температура', value: '21', unit: '°C' }
  const op = '/operations/' + operationId
  await send(operator, op + '/measurements', { ...extra, versionId: second.proposalId,
    startAuthorizationId: draw.startAuthorizationId, occurredAt: new Date().toISOString(), sampleContext: {} }, 409)
  // Queue the real measurement before the ACK at the same organization lock.
  const gate = await owner.connect()
  let measurement, competing
  try {
    await gate.query('BEGIN')
    await gate.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [organizationId])
    // Revoke while a fresh signature and a committed receipt are waiting for the same lock.
    await gate.query("UPDATE devices SET status='revoked' WHERE id=$1", [pending.deviceId])
    const revoked = Promise.all([submit(pending, 403), submit(originalAck, 403)])
    await waitForLock(gate, 2)
    await gate.query('COMMIT')
    assert.deepEqual((await revoked).map(r => r.code), ['device_not_approved', 'device_not_approved'])
    await gate.query("UPDATE devices SET status='approved' WHERE id=$1", [pending.deviceId])
    assert.deepEqual(await submit(originalAck, 200), receipt)
    await gate.query('BEGIN')
    await gate.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [organizationId])
    measurement = send(operator, op + '/measurements', { ...extra, versionId,
      startAuthorizationId: draw.startAuthorizationId, occurredAt: new Date().toISOString(), sampleContext: {} })
    await waitForLock(gate, 1)
    competing = submit(pending, 409)
    await waitForLock(gate, 2)
  } finally {
    await gate.query('ROLLBACK')
    gate.release()
  }
  const [recorded, refused] = await Promise.all([measurement, competing])
  assert.equal(refused.code, 'version_stale')
  await submit(application, 409)
  const refreshed = await get(operator, ackPath)
  const added = refreshed.facts.filter(f => f.eventId === recorded.eventId)
  assert.deepEqual(added.map(f => [f.kind, f.measurementId, f.versionId]), [['measurement_recorded', extra.measurementId, versionId]])
  assert.deepEqual({ ...refreshed, facts: refreshed.facts.filter(f => f.eventId !== recorded.eventId) }, target)
  const replayAndroid = process.env.T14_CLIENTS === "android" ? await androidAck(fixture, refreshed) : null
  const phone = await fixture.secondPhone()
  const clock = await send(phone, '/auth/offline-permit', { bootMarker: '1' }, 200)
  const ready = await sign(refreshed)
  assert.notEqual(clock.deviceId, ready.deviceId)
  assert.equal(clock.authorId, ready.authorId)
  const pathSubmit = op + '/mixing-submissions'
  const context = { versionId, startAuthorizationId: draw.startAuthorizationId, snapshot: (await get(operator, op + '/measurements')).snapshot }
  const { key: handoffKey, body: handoffBody } = signedHandoff(fixture.signers.get('second-phone'), clock.deviceId, clock.authorId, operationId, context)
  const deliver = (actor, status, input = handoffBody) => send(actor, pathSubmit, input, status, 'POST', handoffKey)
  await deliver(operator, 403)
  await deliver(outsider.a, 403)
  await deliver(phone, 403, { ...handoffBody, snapshot: '0'.repeat(64) })
  const lateApply = await sign(refreshed, { type: 'operation_version_apply' })
  const retry = await sign(refreshed)
  console.log('T12 proposals', first.proposalId, second.proposalId, 'source', reading.measurementId)
  return { latest, active, extra, result, replayAndroid, deliver: async current => {
    assert.deepEqual(current, context)
    current.signedOriginal = handoffBody.signedOriginal
    const accepted = await deliver(phone, 201)
    assert.equal(accepted.eventId, handoffKey)
    await submit(lateApply, 409)
    assert.deepEqual(await deliver(phone, 201), accepted)
    await deliver(operator, 403)
    await owner.query("UPDATE operation_assignments SET employee_id=(SELECT id FROM employees WHERE org_id=$1 AND login='test-teammate') WHERE operation_id=$2", [organizationId, operationId])
    try {
      await deliver(phone, 403)
      for (const actor of [operator, phone]) assert.deepEqual((await get(actor, '/sync/critical')).changes[0].data.mixErrors, [])
    } finally {
      await owner.query('UPDATE operation_assignments SET employee_id=$1 WHERE operation_id=$2', [employee, operationId])
    }
    await warnings(phone, true)
    assert.deepEqual(await deliver(phone, 201), accepted)
    return accepted
  }, foreign: outsider.chief, ackHash: receipt.originalHash, race: () => submit(ready, [200, 409]),
    afterHandoff: async () => {
      await get(operator, ackPath, 409)
      await submit(retry, 409)
      assert.deepEqual(await submit(originalAck, 200), receipt)
    } }
}

export async function checkVersions(fixture, run) {
  const { db, get, send, chief, tech, master, operator, order, draw, workshopId, dest } = fixture
  const { operationId, versionId } = draw
  const op = '/operations/' + operationId
  const journal = () => get(master, op + '/measurements')
  const archive = order + '/versions/' + versionId + '/closed-mixes'
  await get(chief, archive, 404)
  const original = await journal()
  const { current, change } = await publishNext(fixture)
  assert.deepEqual(await journal(), original)
  for (const actor of [operator, master]) {
    const queue = await get(actor, '/operations?workshopId=' + workshopId)
    assert.deepEqual(queue.map(row => [row.operationId, row.versionId]), [[operationId, versionId]])
    await send(actor, order + '/versions', change, 403)
  }
  const before = await facts(db)
  const draftId = randomUUID()
  const path = root + '/drafts/' + draftId
  const { revision } = await send(chief, path, { baseRevision: 0, spec: {
    title: 'Следующий замес', description: '', orderPlan: {
      source: { type: 'card', ...change.replacementCard }, result: { quantity: '1', unit: 'шт' },
      route: { mixing: true, batches: [{ mixType: 'А', count: 1, mass: '18', unit: 'kg' }] }
    }
  } }, 200, 'PUT')
  for (const actor of [tech, operator, master]) await get(actor, path, 403)
  const orderId = randomUUID()
  const create = { draftId, draftRevision: revision, mixingStage: 'Учебный замес', orderId }
  assert.equal((await send(chief, root, { ...create, draftRevision: revision + 1 }, 409)).code, 'version_stale')
  const next = await send(chief, root, create)
  const nextOrder = root + '/' + orderId
  const approve = { baseVersionId: next.currentVersionId, action: 'approve', reason }
  await send(chief, nextOrder + '/decision', approve, 403)
  const key = randomUUID()
  const decide = actor => send(actor, nextOrder + '/decision', approve, 200, 'POST', key)
  await assert.rejects(decide({ ...tech, 'x-test-drop': '1' }), { code: 'ECONNRESET' })
  const committed = await get(chief, nextOrder)
  assert.equal(committed.status, 'approved')
  const approved = await decide(tech)
  assert.deepEqual(approved, committed)
  assert.deepEqual(await decide(tech), approved)
  assert.equal(approved.decisions.filter(d => d.action === 'approve').length, 1)
  assert.equal(approved.approvedVersionId, next.currentVersionId)
  assert.equal(approved.versions[0].cardVersionId, change.replacementCard.versionId)
  assert.equal(approved.versions[0].snapshot.plan.requirements.operations[0].requirements, requirement)
  const wrong = { versionId: next.currentVersionId, requestedQuantity: '18', unit: 'kg' }
  assert.equal((await send(operator, op + '/critical-start', wrong, 409)).code, 'version_stale')
  assert.deepEqual(await facts(db), before)
  let review
  const submission = await run(async () => {
    const measured = await journal()
    assert.equal(measured.requirementsVersionId, versionId)
    assert.equal(measured.submissionReview, undefined)
    review = await checkProposals(fixture, measured, approved)
    const updated = await journal()
    assert.equal(updated.measurements.length, measured.measurements.length + 1)
    updated.measurements = updated.measurements.filter(m => m.measurementId !== review.extra.measurementId)
    assert.deepEqual(updated, measured)
    return review
  })
  const { eventId } = submission
  const { latest, active } = review
  const receiptStatus = status => fixture.owner.query(`UPDATE command_idempotency SET status_code=$2
    WHERE operation='mixing_submitted' AND response->>'eventId'=$1`, [eventId, status])
  assert.equal((await receiptStatus(409)).rowCount, 1)
  await review.afterHandoff()
  await receiptStatus(201)
  assert.equal((await get(chief, latest)).projection, undefined)
  const submitted = await journal()
  const source = submitted.measurements.find(m => m.mixingIndicator === 'viscosity')
  await versionedFacts(fixture, active, review.result, source, true)
  assert.equal(submitted.submissionReview.eventId, eventId)
  assert.deepEqual((await get(operator, '/operations?workshopId=' + workshopId)).map(r => [r.operationId, r.versionId]),
    [[operationId, versionId]])
  const close = { versionId, submissionEventId: eventId, decision: 'close', locationId: dest,
    lotNumber: 'T12', packageCode: 'T12', packageKind: 'Бак' }
  const closeKey = randomUUID()
  const finish = () => send(master, op + '/close', close, 201, 'POST', closeKey)
  const output = await finish()
  assert.deepEqual(await finish(), output)
  assert.equal(output.versionId, versionId)
  if (review.replayAndroid) await review.replayAndroid()
  await get(chief, latest, 409)
  const closed = await facts(db)
  const history = await journal()
  assert.equal(history.operationStatus, 'Операция закрыта')
  assert.deepEqual(history.measurements, submitted.measurements)
  const records = await get(chief, archive)
  const [mix] = records
  assert.equal(records.length, 1)
  assert.deepEqual(mix.measurements, history.measurements)
  const [correction] = mix.measurements.find(r => r.mixingIndicator === 'viscosity').corrections
  assert.deepEqual([correction.oldValue, correction.newValue, correction.authorId], ['1.20', '1.25', submission.authorId])
  assert.deepEqual([mix.operationId, mix.versionId, mix.startAuthorizationId, mix.submissionEventId, mix.submittedBy],
    [operationId, versionId, submission.startAuthorizationId, eventId, submission.authorId])
  assert.deepEqual([mix.closeEventId, mix.closedBy, mix.resultEventId, mix.outputLotId, mix.quantity, mix.unit],
    [output.eventId, output.authorId, output.resultEventId, output.outputLotId, output.quantity, output.unit])
  assert.deepEqual(mix.consumptionActionIds, closed.ledger.filter(m => m.kind === 'consumption').map(m => m.action_id))
  assert.equal(mix.startedAt, new Date(closed.starts[0].used_at).toISOString())
  assert.equal(mix.closedAt, new Date(closed.originals.find(e => e.event_id === output.eventId).received_at).toISOString())
  for (const actor of [tech, master, operator, { cookie: chief.cookie }]) await get(actor, archive, 403)
  await get(chief, nextOrder + '/versions/' + versionId + '/closed-mixes', 404)
  const another = await send(tech, cards + '/' + fixture.cardId + '/versions', {
    baseVersionId: change.replacementCard.versionId, requirements: fixture.requirements, reason
  }, 200)
  await send(tech, cards + '/' + fixture.cardId + '/versions/' + another.versionId + '/decision', { action: 'publish', reason }, 204)
  assert.deepEqual(await journal(), history)
  const archived = await get(chief, order)
  assert.equal(archived.routeConfirmation.mixingOperation.closed, true)
  assert.deepEqual(archived.versions, active.versions)
  assert.deepEqual(await get(chief, nextOrder), approved)
  // The live journal stays current-only even when the archive is available.
  const revision2 = await send(chief, order + '/versions', change, 200)
  assert.deepEqual([revision2.status, revision2.approvedVersionId], ['submitted', versionId])
  assert.notEqual(revision2.currentVersionId, versionId)
  assert.deepEqual(await get(chief, archive), records)
  await get(chief, op + '/measurements', 404)
  const approve2 = { ...approve, baseVersionId: revision2.currentVersionId }
  const reapproved = await send(tech, order + '/decision', approve2, 200)
  assert.equal(reapproved.approvedVersionId, revision2.currentVersionId)
  assert.equal(reapproved.routeConfirmation, undefined)
  assert.deepEqual(reapproved.versionError, active.versionError)
  assert.deepEqual(reapproved.versions.slice(1), active.versions)
  assert.equal(reapproved.versions[0].cardVersionId, change.replacementCard.versionId)
  const staleKey = randomUUID()
  const propose = () => send(tech, order + '/versions', change, 409, 'POST', staleKey)
  const stale = await propose()
  assert.equal(stale.code, 'version_stale')
  assert.deepEqual(await propose(), stale)
  const final = await get(chief, order)
  const [proposal, ...versions] = final.versions
  assert.deepEqual(versions, reapproved.versions)
  assert.deepEqual([proposal.proposal, proposal.versionId, proposal.baseVersionId, proposal.authorId],
    [true, stale.proposalId, versionId, reapproved.decisions.at(-1).authorId])
  assert.equal(final.currentVersionId, revision2.currentVersionId)
  assert.deepEqual(await facts(db), closed)
  await get(chief, op + '/measurements', 404)
  await get(chief, order + '/versions/' + final.currentVersionId + '/closed-mixes', 404)
  await get(chief, order + '/versions/' + proposal.versionId + '/closed-mixes', 404)
  await assert.rejects(get({ ...chief, 'x-test-drop': '1' }, archive), { code: 'ECONNRESET' })
  assert.deepEqual(await get(chief, archive), records)
  await browserOrders(fixture, final, approved, mix)
  const foreign = review.foreign
  await get(foreign, latest, 404)
  await send(foreign, latest + '/decision', { applicability, action: 'force_approve', reason, baseVersionId: versionId, operationId }, 404)
  await get(foreign, archive, 404)
  await get({ ...chief, 'X-CSRF-Token': foreign['X-CSRF-Token'] }, archive, 403)
  await send(chief, '/auth/logout', undefined, 204)
  await get(chief, latest, 401)
  await get(chief, archive, 401)
  assert.deepEqual(await facts(db), closed)
  console.log('T12 Chromium, lost approval, new order', next.currentVersionId, 'closed v1', output.eventId)
  const ackCount = closed.originals.filter(e => e.kind === 'operation_version_acknowledged').length
  assert.ok([1, 2].includes(ackCount))
  return { archive, records, latest, ackCount, ackHash: review.ackHash, correctionId: correction.correctionId }
}

async function waitForLock(gate, count) {
  for (let i = 0; i < 1000; i++) {
    if ((await gate.query("SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted")).rowCount >= count) return
  }
  assert.fail('Expected organization lock waiters')
}

export async function raceStart({ state, settings, rest, tech, a, order, operationId, organizationId }, confirmation) {
  const env = { ...process.env, PGHOST: state, PGUSER: 'fixture' }
  const dump = state + '/permit.dump'
  execFileSync('pg_dump', ['-Fc', 'postgres', '-f', dump], { env })
  execFileSync('createdb', ['permit'], { env })
  execFileSync('pg_restore', ['--exit-on-error', '-d', 'permit', dump], { env })
  const db = connect('postgres://mf_thirty@localhost/permit?host=' + state)
  const origin = 'https://127.0.0.1:38479'
  const app = await buildApp({ ...settings, db, webOrigin: origin })
  const post = (actor, url, status, body) => rest('POST', url, status,
    { ...actor, Origin: origin, 'Idempotency-Key': randomUUID() }, body, origin)
  const gate = await db.connect()
  try {
    await app.listen({ host: '127.0.0.1', port: 38479 })
    const before = await facts(db)
    await gate.query('BEGIN')
    await gate.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [organizationId])
    const error = post(tech, order + '/mix-errors', 200, { operationId, versionId: confirmation.versionId,
      severity: 'critical', reason: 'Ошибка до подтверждения запуска' })
    await waitForLock(gate, 1)
    const start = '/operations/' + operationId + '/critical-start'
    const confirm = post(a, start + '/confirm', 409, confirmation)
    await waitForLock(gate, 2)
    await gate.query('COMMIT')
    const stopped = (await error).body
    assert.equal(stopped.versionError.startId, null)
    const queue = await rest('GET', '/operations?workshopId=' + stopped.routeConfirmation.mixingOperation.workshopId,
      200, { ...a, Origin: origin }, undefined, origin)
    assert.deepEqual(queue.body.find(row => row.operationId === operationId).versionError,
      { severity: 'critical', permitted: false, started: false })
    assert.equal((await confirm).body.code, 'quality_restricted')
    assert.equal((await post(a, start, 409, { versionId: confirmation.versionId,
      requestedQuantity: '18', unit: 'kg' })).body.code, 'quality_restricted')
    assert.deepEqual(await facts(db), before)
    console.log('T12 error wins confirmation race, permit unused, ledger unchanged')
  } finally { gate.release(true); await app.close(); await db.end() }
}

async function disputedDraw(fixture, ack, ackPath, active, outsider) {
  const { state, settings, rest, operator, draw, sign } = fixture
  const db = connect('postgres://mf_thirty@localhost/disputed?host=' + state)
  const origin = 'https://127.0.0.1:38474'
  const app = await buildApp({ ...settings, db, webOrigin: origin })
  const post = (url, body, key) => rest('POST', url, 409, { ...operator, Origin: origin, 'Idempotency-Key': key }, body, origin)
  try {
    await app.listen({ host: '127.0.0.1', port: 38474 })
    const before = await facts(db)
    const { versionId, reservationId, positionId, handlingUnitId, lotId, physicalActionId, unit, occurredAt } = draw
    const conflict = await post('/operations/' + draw.operationId + '/mixing-inputs/consume', {
      versionId, reservationId, positionId, handlingUnitId, lotId, physicalActionId, unit, occurredAt,
      expectedReservedRemaining: '18', quantity: '17', remainingObserved: '3', lossObserved: '0',
    }, randomUUID())
    assert.equal(conflict.body.code, 'idempotency_mismatch')
    assert.equal((await post(ackPath, ack, ack.eventId)).body.code, 'version_stale')
    assert.deepEqual(await facts(db), before)
    const peers = [operator, fixture.master, outsider].map(headers =>
      new WebSocket('wss://127.0.0.1:38474/api/v1/sync/signals', { headers, ca: readFileSync(state + '/ca.pem') }))
    const leaked = []
    peers[2].on('message', data => leaked.push(String(data)))
    let stopped
    try {
      await Promise.all(peers.map(peer => once(peer, 'open')))
      const frames = peers.slice(0, 2).map(peer => once(peer, 'message', { signal: AbortSignal.timeout(15000) }))
      ;[stopped] = await Promise.all([browserOrders({ ...fixture, origin }, active, null, null, { stop: true }), ...frames])
      for (const [data, binary] of await Promise.all(frames)) assert.deepEqual([String(data), binary], ['critical', false])
      assert.equal(peers[2].readyState, WebSocket.OPEN)
      assert.deepEqual(leaked, [])
      for (const actor of [operator, fixture.master, outsider]) {
        const { body } = await rest('GET', '/sync/critical', 200, { ...actor, Origin: origin }, undefined, origin)
        assert.deepEqual(body.changes[0].data.mixErrors, actor === outsider ? [] :
          [{ operationId: draw.operationId, orderId: active.orderId, severity: 'critical', permitted: false }])
      }
      const journal = await rest('GET', '/operations/' + draw.operationId + '/measurements', 200, { ...operator, Origin: origin }, undefined, origin)
      assert.equal(journal.body.submissionBlocked, true)
      console.log('A5.8 WSS operator + supervisor, scoped HTTPS stop, foreign session silent')
    } finally { peers.forEach(peer => peer.terminate()) }
    assert.equal(stopped.versionError.severity, 'critical')
    assert.equal(stopped.versionError.permitted, false)
    assert.equal((await post(ackPath, ack, ack.eventId)).body.code, 'quality_restricted')
    const op = '/operations/' + draw.operationId
    const context = { versionId, startAuthorizationId: draw.startAuthorizationId }
    const measurement = { ...context, measurementId: randomUUID(), parameter: 'Температура',
      value: '21', unit: '°C', occurredAt: new Date().toISOString(), sampleContext: {} }
    assert.equal((await post(op + '/measurements', measurement, randomUUID())).body.code, 'quality_restricted')
    const late = signedHandoff(sign, ack.deviceId, ack.authorId, draw.operationId, { ...context, snapshot: 'a'.repeat(64) })
    const resend = () => post(op + '/mixing-submissions', late.body, late.key)
    const receipt = (await resend()).body
    assert.equal(receipt.status, 'conflict')
    assert.deepEqual((await resend()).body, receipt)
    const after = await facts(db)
    const event = after.originals.find(e => e.event_id === late.key)
    assert.equal(event.original, late.body.signedOriginal)
    after.originals = after.originals.filter(e => e !== event)
    assert.deepEqual(after, before)
    console.log('T12 critical warning, preserved signed conflict, no ledger change')
    console.log('T12 HTTPS: disputed draw blocks new ACK, one debit, no activation')
  } finally { await app.close(); await db.end() }
}

async function applyCopy(fixture, order, ack, application, path, foreign) {
  const android = process.env.T14_CLIENTS === 'android'
  const attempts = []
  const { chief, master, operator, rest, settings, draw, state, sign } = fixture
  const origin = 'https://127.0.0.1:38475'
  const db = connect('postgres://mf_thirty@localhost/applied?host=' + state)
  const app = await buildApp({ ...settings, db, webOrigin: origin })
  app.addHook('onSend', async (request, reply, payload) => {
    if (android && request.url.endsWith('/close') && reply.statusCode === 201) {
      attempts.push([request.headers['idempotency-key'], request.body, JSON.parse(payload)])
      if (attempts.length === 1) reply.raw.destroy()
    }
    if (request.headers['x-test-drop'] && reply.statusCode === 200) reply.raw.destroy()
    return payload
  })
  const { operationId, startAuthorizationId, versionId: base } = draw
  const op = '/operations/' + operationId
  const versionId = application.payload.versionId
  const call = async (actor, url, status, body, key = randomUUID()) => (await rest(body ? 'POST' : 'GET', url, status,
    { ...actor, Origin: origin, 'Idempotency-Key': key }, body, origin)).body
  const journal = () => call(operator, op + '/measurements', 200)
  const submit = (body, status, actor = operator) => call(actor, path, status, body, body.eventId)
  const handoff = snapshot => signedHandoff(sign, application.deviceId, application.authorId, operationId,
    { versionId: base, startAuthorizationId, snapshot })
  try {
    await app.listen({ host: '127.0.0.1', port: 38475 })
    const before = await facts(db)
    const old = await journal()
    const late = handoff(old.snapshot)
    assert.equal((await submit({ ...ack, type: application.type }, 403)).code, 'invalid_offline_proof')
    await submit(application, 403, master)
    const receipt = await submit(ack, 200)
    assert.equal(receipt.applied, false)
    assert.deepEqual(await journal(), old)
    let phase, submitted, applied
    if (android) {
      const send = (actor, url, body, status) => call(actor, url, status, body)
      phase = await androidAck({ ...fixture, db, send }, application.payload.evidence, true)
      const current = await journal()
      assert.deepEqual([current.versionId, current.requirementsVersionId], [base, versionId])
      assert.ok(current.submittedEventId)
      submitted = { eventId: current.submittedEventId }
      const fresh = current.measurements.filter(m => m.versionId === versionId)
      assert.equal(fresh.length, 5)
      assert.equal(current.latestMeasurementIds.viscosity, fresh.find(m => m.mixingIndicator === 'viscosity').measurementId)
    } else {
      await assert.rejects(submit(application, 200, { ...operator, 'x-test-drop': '1' }), { code: 'ECONNRESET' })
      applied = await submit(application, 200)
      assert.equal(applied.applied, true)
      assert.equal(applied.originalHash, createHash('sha256').update(JSON.stringify(application)).digest('hex'))
      assert.deepEqual(await submit(ack, 200), receipt)
      await submit({ ...application, payload: { ...application.payload, reason: 'Замена' } }, 409)
      const after = await facts(db)
      after.originals = after.originals.filter(e => ![application.eventId, ack.eventId].includes(e.event_id))
      assert.deepEqual(after, before)
      const bases = await call(operator, op + '/mixing-inputs/remaining-bases', 200)
      assert.deepEqual([bases.startVersionId, bases.versionId], [base, versionId])
      const remaining = JSON.parse(before.originals.find(row => row.kind === 'remaining_confirmed').original)
      const confirmPath = op + '/mixing-inputs/confirm-remaining'
      const recovered = await call(operator, confirmPath, 201, remaining.payload, remaining.requestId)
      assert.equal(recovered.eventId, remaining.eventId)
      assert.equal(recovered.versionId, base)
      await call(operator, confirmPath, 409, remaining.payload)
      const current = await journal()
      assert.deepEqual([current.versionId, current.requirementsVersionId], [base, versionId])
      assert.ok(current.measurements.every(m => m.versionId === base))
      assert.ok(current.missingMixingIndicators.includes('viscosity'))
      const context = { versionId, startAuthorizationId }
      const send = (body, status) => call(operator, op + '/mixing-submissions', status, body)
      await send({ ...context, snapshot: current.snapshot }, 409)
      const record = (input, status = 201) => call(operator, op + '/measurements', status, {
        ...context, measurementId: randomUUID(), occurredAt: new Date().toISOString(), sampleContext: {}, ...input })
      const targets = order.versions[0].snapshot.plan.requirements.targets
      for (const { field: parameter, unit, mixingIndicator } of targets) {
        const reading = { parameter, unit, mixingIndicator, value: '2' }
        await record({ ...reading, versionId: base }, 409)
        await record(reading)
      }
      await record({ parameter: 'Масса суспензии', unit: 'kg', measurementPurpose: 'suspension_mass', value: '18' })
      const ready = await journal()
      const signed = signedHandoff(sign, application.deviceId, application.authorId, operationId,
        { ...context, snapshot: ready.snapshot })
      submitted = await call(operator, op + '/mixing-submissions', 201, signed.body, signed.key)
      // A later variant must block use of disputed material without hiding the application or losing late v1.
      const env = { ...process.env, PGHOST: state, PGUSER: 'fixture' }
      const dump = state + '/applied.dump'
      execFileSync('pg_dump', ['-Fc', 'applied', '-f', dump], { env })
      execFileSync('createdb', ['variant'], { env })
      execFileSync('pg_restore', ['--exit-on-error', '-d', 'variant', dump], { env })
      const restored = connect('postgres://mf_thirty@localhost/variant?host=' + state)
      const endpoint = 'https://127.0.0.1:38476'
      const fork = await buildApp({ ...settings, db: restored, webOrigin: endpoint })
      try {
        await fork.listen({ host: '127.0.0.1', port: 38476 })
        const post = (url, status, body, key) => rest('POST', url, status,
          { ...operator, Origin: endpoint, 'Idempotency-Key': key }, body, endpoint)
        await post(confirmPath, 409, { ...remaining.payload, remeasured: true }, remaining.requestId)
        assert.deepEqual((await post(path, 200, application, application.eventId)).body, applied)
        await rest('GET', op + '/close-review', 409, { ...master, Origin: endpoint }, undefined, endpoint)
        const delayed = await post(op + '/mixing-submissions', 409, late.body, late.key)
        assert.equal(delayed.body.code, 'late_mixing_submission')
        assert.deepEqual((await post(op + '/mixing-submissions', 409, late.body, late.key)).body, delayed.body)
      } finally { await fork.close(); await restored.end() }
    }
    const original = async kind => {
      const rows = (await facts(db)).originals.filter(e => e.kind === kind)
      assert.equal(rows.length, 1)
      return JSON.parse(rows[0].original)
    }
    const transition = await original('operation_version_apply')
    const accepted = await original('mixing_submitted')
    assert.deepEqual([accepted.eventId, accepted.versionId, accepted.revision], [submitted.eventId, versionId, 1])
    assert.equal(JSON.parse(accepted.payload.signedOriginal).eventId, submitted.eventId)
    const close = { versionId, submissionEventId: submitted.eventId,
      decision: 'close', locationId: fixture.dest, lotNumber: 'LIVE', packageCode: 'LIVE', packageKind: 'Бак' }
    const rejectClose = body => call(master, op + '/close', 409, body)
    assert.equal((await rejectClose({ ...close, submissionEventId: late.key })).code, 'version_stale')
    const deliver = () => call(operator, op + '/mixing-submissions', 409, late.body, late.key)
    const conflict = await deliver()
    assert.equal(conflict.transitionId, transition.eventId)
    assert.equal(conflict.originalHash, createHash('sha256').update(late.body.signedOriginal).digest('hex'))
    assert.equal((await rejectClose(close)).code, 'late_mixing_submission')
    const { submissionConflicts: [pending] } = await call(chief, op + '/measurements', 200)
    const decision = { conflictId: conflict.conflictId, reviewHash: pending.reviewHash, decision: 'resolve', reason }
    for (const actor of [operator, master, fixture.tech]) await call(actor, op + '/submission-resolutions', 403, decision)
    await call(foreign, op + '/submission-resolutions', 404, decision)
    if (android) await phase('blocked', submitted.eventId)
    assert.deepEqual(await deliver(), conflict)
    assert.equal((await call(master, op + '/close-review', 409)).code, 'late_mixing_submission')
    await browserOrders({ ...fixture, origin }, order, null, null, { resolve: true })
    const review = await call(master, op + '/close-review', 200)
    assert.deepEqual([review.versionId, review.submissionEventId], [versionId, submitted.eventId])
    if (android) {
      await phase('close', submitted.eventId)
      await phase('retryClose')
      assert.equal(attempts.length, 2)
      assert.deepEqual(attempts[1], attempts[0])
      assert.deepEqual(attempts[0][1], close)
      await phase('quality')
      const quality = await original('production_quality_decided')
      assert.deepEqual([quality.versionId, quality.submissionEventId, quality.conclusion], [versionId, submitted.eventId, 'positive'])
    } else await call(master, op + '/close', 201, close)
    const [closed] = await call(chief, fixture.order + '/versions/' + base + '/closed-mixes', 200)
    assert.equal(closed.transition.eventId, transition.eventId)
    assert.deepEqual(await original('operation_version_apply'), transition)
    assert.deepEqual(await original('mixing_submitted'), accepted)
    assert.deepEqual(await submit(ack, 200), receipt)
    if (!android) assert.deepEqual(await submit(application, 200), applied)
    const { ledger } = await facts(db)
    for (const kind of ['consumption', 'output']) assert.equal(ledger.filter(m => m.kind === kind).length, 1)
    console.log('T12 HTTPS signed application, lost response, late v1, Chromium resolution, whole v2 closed', process.env.T14_CLIENTS)
  } finally { await app.close(); await db.end() }
}

async function resolveCopy(fixture, order, diff, reading, ack, ackPath, foreign) {
  const { db, chief, master, operator, rest, settings, draw } = fixture
  const origin = 'https://127.0.0.1:38474'
  const op = '/operations/' + draw.operationId
  const path = op + '/submission-resolutions'
  let staged
  const app = await buildApp({ ...settings, db, webOrigin: origin,
    async testBatchLoader(tx, actor, operation, fail) {
      const start = await currentBatch(tx, actor, operation, fail)
      assert.equal(start.id, staged.batch.id)
      const batch = { ...start, transition: staged.batch.transition, effective: staged.batch.effective }
      return { batch, ...await batchFacts(tx, actor.org_id, operation, batch) }
    } })
  const call = (actor, url, status, body, key = randomUUID()) => rest(body ? 'POST' : 'GET', url, status,
    { ...actor, Origin: origin, 'Idempotency-Key': key }, body, origin)
  try {
    await app.listen({ host: '127.0.0.1', port: 38474 })
    const receipt = await call(operator, ackPath, 200, ack, ack.eventId)
    staged = await versionedFacts(fixture, order, diff, reading)
    const journal = async () => (await call(chief, op + '/measurements', 200)).body
    const { submissionConflicts: [first], latestSubmission } = await journal()
    assert.equal(first.ack.eventId, ack.eventId)
    const decision = { conflictId: first.conflictId, reviewHash: first.reviewHash, decision: 'resolve', reason: 'Проверены партия и измерения' }
    const damaged = connect('postgres://fixture@localhost/late?host=' + fixture.state)
    try {
      const replace = response => damaged.query('UPDATE command_idempotency SET response=$2 WHERE request_id=$1 AND operation=$3',
        [ack.eventId, response, ack.type])
      await replace({ ...receipt.body, deviceId: randomUUID() })
      assert.equal((await journal()).submissionConflicts[0].reviewHash, undefined)
      await call(chief, path, 409, decision)
      await replace(receipt.body)
    } finally { await damaged.end() }
    for (const actor of [operator, master, fixture.tech]) await call(actor, path, 403, decision)
    await call(foreign, path, 404, decision)
    await call(chief, path, 409, { ...decision, reviewHash: '0'.repeat(64) })
    const { body, key } = staged.second
    const late = () => call(operator, op + '/mixing-submissions', 409, body, key)
    const other = await late()
    assert.equal(other.body.code, 'late_mixing_submission')
    const keys = [randomUUID(), randomUUID()]
    const race = await Promise.all(keys.map(id => call(chief, path, [201, 409], decision, id)))
    const won = race.findIndex(r => r.status === 201)
    assert.equal(race[1 - won].body.code, 'version_stale')
    assert.deepEqual((await call(chief, path, 201, decision, keys[won])).body, race[won].body)
    await call(chief, path, 409, { ...decision, reason: 'Замена' }, keys[won])
    assert.equal((await call(master, op + '/close-review', 409)).body.code, 'late_mixing_submission')
    assert.equal((await journal()).submissionConflicts.length, 1)
    await browserOrders({ ...fixture, origin }, order, null, null, { resolve: true })
    const resolved = await journal()
    assert.equal(resolved.submissionResolutions.length, 2)
    assert.deepEqual(resolved.latestSubmission, latestSubmission)
    assert.deepEqual((await late()).body, other.body)
    const owner = connect('postgres://fixture@localhost/late?host=' + fixture.state)
    try {
      await owner.query('UPDATE reservations SET remaining=1 WHERE id=$1 AND remaining=0', [draw.reservationId])
      assert.equal((await call(master, op + '/close-review', 409)).body.code, 'quality_restricted')
      await owner.query('UPDATE reservations SET remaining=0 WHERE id=$1', [draw.reservationId])
      await owner.query("UPDATE employees SET role='supervisor' WHERE id=$1", [race[won].body.chief])
      await call(chief, path, 403, decision, keys[won])
      await owner.query("UPDATE employees SET role='chief' WHERE id=$1", [race[won].body.chief])
    } finally { await owner.end() }
    const review = (await call(master, op + '/close-review', 200)).body
    assert.equal(review.submissionEventId, latestSubmission.eventId)
    await call(master, op + '/close', 201, { versionId: review.versionId, submissionEventId: review.submissionEventId,
      decision: 'close', locationId: fixture.dest, lotNumber: 'T12-v2', packageCode: 'T12-v2', packageKind: 'Бак' })
    const archive = await call(chief, fixture.order + '/versions/' + draw.versionId + '/closed-mixes', 200)
    assert.deepEqual(archive.body[0].submissionResolutions, resolved.submissionResolutions)
    console.log('T12 HTTPS: two individual decisions, concurrent replay, Chromium, unchanged v2 closed')
  } finally { await app.close() }
}

async function browserOrders({ origin, organizationId, password }, current, approved, mix, approval) {
  const browser = await chromium.launch({ env: { ...process.env, HOME: process.env.T14_HOME },
    executablePath: process.env.CHROME_BIN || '/usr/bin/chromium', args: ['--no-proxy-server'] })
  try {
    const page = await browser.newPage()
    const click = name => page.getByRole('button', { name, exact: true }).click()
    await page.goto(origin)
    for (const [field, value] of Object.entries({ organizationId, login: 'test-chief', password })) {
      await page.locator('input[name=' + field + ']').fill(value)
    }
    await click('Войти')
    await click('ПЗ')
    await click('Обновить ПЗ')
    for (const order of mix || approval?.resolve || approval?.stop ? [current] : [approved, current]) {
      const { title, plan } = order.versions.find(v => v.versionId === order.currentVersionId).snapshot
      const response = page.waitForResponse(r => r.url().endsWith('/production-orders/' + order.orderId))
      await click(order.number + ' · ' + title)
      assert.deepEqual(await (await response).json(), order)
      await page.locator('article').getByText('Учебный замес · ' + plan.requirements.operations[0].requirements + ' · Критическая стадия').first().waitFor()
    }
    if (approval?.resolve) {
      await click('Показать измерения')
      await page.getByText('Подписанный оригинал v1').click()
      await page.getByText(/Измерены четыре показателя и масса/).first().waitFor()
      await page.getByLabel('Основание решения').fill('Сверены оригинал и остаток')
      const confirmed = page.getByLabel(/Сверил оригинал/)
      await confirmed.check()
      const refreshed = page.waitForResponse(r => r.url().endsWith('/measurements'))
      await click('Обновить измерения')
      await refreshed
      assert.equal(await page.getByLabel('Основание решения').inputValue(), 'Сверены оригинал и остаток')
      assert.equal(await confirmed.isChecked(), false)
      await confirmed.check()
      await click('Разрешить этот конфликт')
      await page.getByText(/Конфликт разрешён.*Сверены оригинал и остаток/).waitFor()
      return
    }
    await page.getByText('Версии и решения', { exact: true }).click()
    if (approval?.stop) {
      await page.getByLabel('Ошибка версии запуска').selectOption('critical')
      await page.getByLabel('Обоснование критичности').fill('Риск качества замеса')
      const response = page.waitForResponse(r => r.url().endsWith('/mix-errors'))
      await click('Зарегистрировать ошибку и запретить новые циклы')
      await page.getByText(/Физическое выполнение не подтверждено/).waitFor()
      return await (await response).json()
    }
    if (!mix) {
      const head = current.versions[0]
      await page.getByText('Версия ' + head.version + ' · Предложение · ' + head.reason, { exact: true }).click()
      for (const label of ['Исправление некритической ошибки', 'Разрешаю продолжить текущий цикл']) {
        const control = page.getByLabel(label)
        assert.equal(await control.isChecked(), false)
        await control.check()
      }
      await page.getByLabel('Обоснование продолжения').fill(approval.force.applicability.reason)
      await page.getByLabel('Причина утверждения предложения').fill(approval.force.reason)
      const response = page.waitForResponse(r => r.url().endsWith(approval.latest + '/decision'))
      await click('Форсировать утверждение предложения')
      const result = await response
      assert.equal(result.status(), 200)
      assert.deepEqual(result.request().postDataJSON(), approval.force)
      await page.getByText(/Предложение без применения/).nth(1).waitFor()
      assert.equal(await page.getByLabel('Причина утверждения предложения').count(), 0)
      const proposal = current.versions[1]
      await page.getByText('Версия ' + proposal.version + ' · Предложение · ' + proposal.reason, { exact: true }).click()
      await page.getByText(/Контроль результата · Записать результат контроля/).first().waitFor()
      return await result.json()
    } else {
      const version = current.versions.find(v => v.versionId === mix.versionId)
      await page.getByText('Версия ' + version.version + ' · ' + version.reason, { exact: true }).click()
      const response = page.waitForResponse(r => r.url().endsWith('/versions/' + mix.versionId + '/closed-mixes'))
      await click('Показать закрытые замесы')
      const result = await response
      assert.equal(result.headers()['cache-control'], 'no-store')
      assert.deepEqual(await result.json(), [mix])
      await page.getByText('Партия ' + mix.outputLotId + ' · Версия ПЗ ' + mix.versionId).waitFor()
      await page.getByText(/Исправление 1.20 → 1.25/).waitFor()
      await page.evaluate(() => new BroadcastChannel('mf-session-changed').postMessage('logout'))
      await page.getByText(/Исправление 1.20 → 1.25/).waitFor({ state: 'detached' })
    }
  } finally {
    await browser.close()
  }
}

async function androidStop(fixture, active) {
  const { state, settings, rest, draw } = fixture
  const db = connect('postgres://mf_thirty@localhost/disputed?host=' + state)
  const origin = 'https://127.0.0.1:38474'
  const app = await buildApp({ ...settings, db, webOrigin: origin })
  const attempts = []
  const receipts = []
  const ready = Promise.withResolvers()
  let missed = 0
  let offline = true
  app.server.prependListener('upgrade', (_request, socket) => {
    if (offline) {
      missed++
      socket.destroy()
    }
  })
  app.addHook('preHandler', async (request, reply) => {
    // Let the workshop poll observe the block first, then lose Wi-Fi before critical catches up.
    if (offline && attempts.length && request.url.endsWith('/sync/critical')) return reply.code(503).send({})
    if (request.url.endsWith('/mixing-submissions')) {
      attempts.push([request.headers['idempotency-key'], request.body])
      if (attempts.length === 1) {
        ready.resolve()
        return reply.code(503).send({ message: 'Тест потери связи' })
      }
    }
  })
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.endsWith('/mixing-submissions') && reply.statusCode === 409) {
      receipts.push(JSON.parse(payload))
      if (receipts.length === 1) reply.raw.destroy()
      if (receipts.length === 2) return '{'
      if (receipts.length === 3) return JSON.stringify({ ...receipts[2], eventId: randomUUID() })
    }
    return payload
  })
  try {
    await app.listen({ host: '127.0.0.1', port: 38474 })
    const before = await facts(db)
    const send = (actor, url, body, status) => rest('POST', url, status,
      { ...actor, Origin: origin, 'Idempotency-Key': randomUUID() }, body, origin)
    const phase = await androidAck({ ...fixture, db, send }, null, false, 38474)
    const watch = phase('cache')
    await Promise.race([ready.promise, watch.then(() => assert.fail('Missing pending handoff'))])
    const [stopped] = await Promise.all([browserOrders({ ...fixture, origin }, active, null, null, { stop: true }), watch])
    assert.equal(attempts.length, 1)
    assert.ok(missed > 0)
    offline = false
    await phase('watch')
    await phase('resume')
    assert.deepEqual(attempts, Array(5).fill(attempts[0]))
    const [key, body] = attempts[0]
    assert.deepEqual(receipts, Array(4).fill(receipts[0]))
    assert.equal(receipts[0].errorId, stopped.versionError.id)
    assert.equal(receipts[0].eventId, key)
    assert.equal(receipts[0].operationId, draw.operationId)
    assert.equal(receipts[0].status, 'conflict')
    const after = await facts(db)
    const event = after.originals.find(e => e.event_id === key)
    assert.equal(event.original, body.signedOriginal)
    after.originals = after.originals.filter(e => e !== event)
    assert.deepEqual(after, before)
    console.log('T12 Android cached handoff, supervisor refresh, operator reconnect, exact conflict replay, unchanged ledger')
  } finally { await app.close(); await db.end() }
}

async function androidAck({ db, send, chief, organizationId, password, draw }, evidence, apply = false, port = apply ? 38475 : 38473) {
  const { promisify } = await import('node:util')
  const { execFile } = await import('node:child_process')
  const device = randomUUID()
  const fixture = { origin: 'https://10.0.2.2:' + port, org: organizationId, password, device,
    author: draw.authorId, operationId: draw.operationId, versionId: draw.versionId, startId: draw.startAuthorizationId }
  const phase = async name => {
    const register = name === 'register'
    const { stdout } = await promisify(execFile)('adb', ['shell', 'am', 'instrument', '-w', '-e', 'class',
      'ru.productionmf.v2.ServerFlowTest#' + (register ? 'signedReserveFlow' : 'personalVersionAck'),
      '-e', 'phase', name, '-e', register ? 'mfReserve' : 'mfVersionAck', Buffer.from(JSON.stringify(fixture)).toString('base64'),
      'ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner'], { timeout: 150000 })
    assert.match(stdout, /OK \(1 test\)/)
    console.log('T12 Android', name)
  }
  await phase('register')
  await send(chief, '/devices/' + device + '/decision', { status: 'approved', reason: 'Synthetic T12' }, 200)
  if (!evidence) return phase
  if (apply) {
    fixture.effective = evidence.diff.proposalId
    await phase('apply')
    return (name, submission) => {
      fixture.submission = submission
      return phase(name)
    }
  }
  await phase('lost')
  const stored = async () => {
    const { rows } = await db.query(`SELECT original, encode(original_hash,'hex') AS hash FROM server_events
      WHERE org_id=$1 AND device_id=$2 AND kind='operation_version_acknowledged'`, [organizationId, device])
    assert.equal(rows.length, 1)
    return rows[0]
  }
  const row = await stored()
  assert.deepEqual(JSON.parse(row.original).payload.evidence, evidence)
  assert.equal(createHash('sha256').update(row.original).digest('hex'), row.hash)
  const size = Buffer.byteLength(row.original)
  assert.ok(size <= 48 * 1024)
  console.log('T12 Android signed bytes', size, row.hash)
  fixture.hash = row.hash
  await phase('other')
  return async () => {
    await phase('retry')
    assert.deepEqual(await stored(), row)
  }
}
