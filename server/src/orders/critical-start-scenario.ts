import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { withRestrictions, reuseOrders, verifyRechecks, correctDensity, checkClosedDensity, seedIssuedMix, outputDamageCommands, verifyProductionChain, operatorDelivery, expect, type Headers, type Request, type RawReceipt } from './production-chain-scenario.js'
import { hashSecret, transaction } from '../db.js'

function oneMicrosecondBefore(startedAt: string) {
  assert.match(startedAt, /\.\d{6}Z$/)
  const micros = Number(startedAt.slice(-4, -1))
  const millis = Date.parse(startedAt) - (micros === 0 ? 1 : 0)
  return new Date(millis).toISOString().replace('Z', String((micros + 999) % 1000).padStart(3, '0') + 'Z')
}

export async function verifyCriticalStart({
  owner, org, workshop, author, receiver, replacement, operator, otherOperator, chief, request, readers, delivery, localQa, receiveRaw, signDamage, operatorDevice, verifyAssignments, verifyQuality,
}: {
  owner: Pool; org: string; workshop: string; author: string; receiver: string; replacement: string;
  delivery: {
    itemId: string; lotId: string; existingUnit: string; incomingUnit: string; transferId: string; receive: () => Promise<string>
  }
  receiveRaw: (itemId: string, locationId: string) => Promise<RawReceipt>
  verifyAssignments: (operation: string, change: () => Promise<void>) => Promise<void>
  verifyQuality: (position: string, before: string | null, after: string | null, change: () => Promise<void>) => Promise<void>
  signDamage: (fields: Buffer) => string
  operatorDevice: string
  localQa: { author: string; device: string }
  readers: Record<'foreignOperator' | 'localQa' | 'foreignQa' | 'master' | 'outsideMaster' | 'foreignChief' | 'teammate' | 'tech' | 'qa' | 'warehouse', Headers>;
  operator: Headers; otherOperator: Headers; chief: Headers; request: Request;
}) {
  const fixture = await transaction(owner, async tx => {
    const [item, lot, unit, position, location, inbound, action] = Array.from({ length: 7 }, randomUUID)
    await tx.query(`INSERT INTO items (id,org_id,sku,name,kind,unit,created_by)
      VALUES ($1,$2,'T03-RAW','Учебное сырьё T03','raw','kg',$3)`, [item, org, author])
    await tx.query("INSERT INTO locations (id,org_id,workshop_id,code) VALUES ($1,$2,$3,'Учебная полка T03')", [location, org, workshop])
    const original = JSON.stringify({ type: 'inventory_inbound', eventId: inbound })
    await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,kind,original,original_hash,scope_revision)
      VALUES ($1,$2,$3,'inventory_inbound',$4,$5,0)`, [org, inbound, author, original, hashSecret(original)])
    await tx.query(`INSERT INTO lots (org_id,id,item_id,number,manufacturer,input_check_required,created_event_id)
      VALUES ($1,$2,$3,'T03','Test',false,$4)`, [org, lot, item, inbound])
    await tx.query("INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,'T03-10','package')", [org, unit, lot])
    await tx.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
      VALUES ($1,$2,$3,$4,$5,10)`, [org, position, lot, unit, location])
    await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)',
      [org, action, inbound, hashSecret(original)])
    await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,supplier,arrived_at)
      VALUES ($1,$2,$3,$4,'inventory_inbound',10,'Test',clock_timestamp())`, [org, randomUUID(), position, action])
    const [itemB, lotB] = Array.from({ length: 2 }, randomUUID)
    await tx.query(`INSERT INTO items (id,org_id,sku,name,kind,unit,created_by)
      VALUES ($1,$2,'T03-RAW-B','Учебное сырьё B','raw','kg',$3)`, [itemB, org, author])
    await tx.query(`INSERT INTO lots (org_id,id,item_id,number,manufacturer,input_check_required,created_event_id)
      VALUES ($1,$2,$3,'T03-B','Test',false,$4)`, [org, lotB, itemB, inbound])
    const [lossItem, lossLot] = Array.from({ length: 2 }, randomUUID)
    await tx.query(`INSERT INTO items (id,org_id,sku,name,kind,unit,created_by)
      VALUES ($1,$2,'T02-LOSS','Учебное сырьё для подготовки','raw','kg',$3)`, [lossItem, org, author])
    await tx.query(`INSERT INTO lots (org_id,id,item_id,number,manufacturer,input_check_required,created_event_id)
      VALUES ($1,$2,$3,'T02-LOSS','Test',false,$4)`, [org, lossLot, lossItem, inbound])
    const operations = []
    const single = [{ itemId: item, quantityPerBatch: '1' }]
    const kit = [{ itemId: item, quantityPerBatch: '0.5' }, { itemId: itemB, quantityPerBatch: '0.375' }]
    const suspension = randomUUID()
    await tx.query(`INSERT INTO items (id,org_id,sku,name,kind,unit,created_by)
      VALUES ($1,$2,'T03-OUTPUT','Суспензия','intermediate','g',$3)`, [suspension, org, author])
    const pending = [{ itemId: lossItem, quantityPerBatch: '1', preparationRequired: false }]
    const free = [...pending]
    for (const materials of [
      single, single, kit, kit,
      [{ itemId: itemB, quantityPerBatch: '0.5' }],
      [{ itemId: lossItem, quantityPerBatch: '1', preparationRequired: true }],
      [{ itemId: lossItem, quantityPerBatch: '0.25', preparationRequired: false },
        { itemId: itemB, quantityPerBatch: '0.75', preparationRequired: false }],
      // Separate approved batch needs 8 g of the material from the warehouse scenario.
      [{ itemId: delivery.itemId, quantityPerBatch: '1' }],
      pending, free, pending, pending, pending,
    ]) {
      const mixOutputs = materials === pending || materials === free
        ? [{ mixType: 'А', itemId: suspension.toUpperCase(), qcRequired: materials === pending }] : undefined
      const mass = !mixOutputs && materials[0].itemId === lossItem && materials.length === 1 ? '18' : '8'
      // Keep both competing versions as legacy snapshots without indicator codes.
      const legacy = materials.length > 1 && materials[0].itemId === item
      const { operation, version, order } = await seedIssuedMix(tx, org, author, workshop, materials, mass,
        legacy, materials[0].itemId === lossItem, mixOutputs)
      await tx.query(`INSERT INTO operation_assignments (org_id,order_id,order_version_id,operation_id,employee_id,author_id,reason,revision)
        VALUES ($1,$2,$3,$4,$5,$6,'Назначение T03',1)`, [org, order, version, operation, receiver, author])
      operations.push({ operation, version, order })
    }
    return { suspension, item, itemB, lossItem, location, position, operations, lot, lotB, lossLot, action }
  })
  const [first, second, kitA, kitB, partial, preparation, twoInputs, fromWarehouse, pendingBatch, freeBatch, failedBatch, isolatedBatch, damagedBatch] = fixture.operations
  const send = (target: typeof first, key = randomUUID(), existingAuthorizationId?: string, access = operator,
    versionId = target.version, requestedQuantity = '8',
  ) => request('POST', '/operations/' + target.operation + '/critical-start',
    { ...access, 'idempotency-key': key }, { versionId, requestedQuantity, unit: 'kg', existingAuthorizationId })
  const confirm = (target: typeof first, startRequestId: string, receipt: { startAuthorizationId: string; confirmationToken: string },
    key = randomUUID(), recover = false, access = operator,
  ) => request('POST', '/operations/' + target.operation + '/critical-start/confirm' + (recover ? '?recover=true' : ''),
    { ...access, 'idempotency-key': key }, { versionId: target.version, startAuthorizationId: receipt.startAuthorizationId,
      confirmationToken: receipt.confirmationToken, startRequestId })
  const reassign = (target: typeof first) => request('PATCH', '/operations/' + target.operation + '/assignment',
    { ...chief, 'idempotency-key': randomUUID() }, { employeeId: replacement, baseRevision: 1 })
  const contextPath = '/operations/' + first.operation + '/critical-start'
  assert.deepEqual(expect(await request('GET', contextPath, operator), 200),
    { operationId: first.operation, versionId: first.version, requestedQuantity: '8', unit: 'kg' })
  expect(await request('GET', contextPath, otherOperator), 403, 'permission_denied')
  expect(await request('GET', contextPath, chief), 403, 'permission_denied')

  const totals = async () => (await owner.query(`
    SELECT (SELECT count(*)::int FROM start_authorizations WHERE org_id=$1) AS authorizations,
      (SELECT count(*)::int FROM reservations WHERE (org_id,position_id)=($1,$2)) AS reserves,
      (SELECT coalesce(sum(remaining),0)::text FROM reservations WHERE (org_id,position_id)=($1,$2)) AS reserved,
      (SELECT count(*)::int FROM stock_movements WHERE (org_id,position_id)=($1,$2)) AS movements,
      (SELECT physical_quantity::text FROM stock_positions WHERE (org_id,id)=($1,$2)) AS physical`,
  [org, fixture.position])).rows[0]
  assert.deepEqual(await totals(), { authorizations: 0, reserves: 0, reserved: '0', movements: 1, physical: '10' })
  expect(await send(first, randomUUID(), undefined, chief), 403, 'permission_denied')
  expect(await send(first, randomUUID(), undefined, otherOperator), 403, 'permission_denied')
  expect(await send(first, randomUUID(), undefined, operator, randomUUID()), 409, 'version_stale')
  expect(await send(first, randomUUID(), undefined, operator, first.version, '7'), 409, 'quantity_exceeds_authorization')
  const keys = [randomUUID(), randomUUID()]
  const results = await Promise.all([send(first, keys[0]), send(second, keys[1])])
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409], results.map(r => r.body).join('\n'))
  const winningIndex = results.findIndex(r => r.statusCode === 200)
  const winner = fixture.operations[winningIndex]
  const key = keys[winningIndex]
  const receipt = expect(results[winningIndex], 200)
  expect(results[1-winningIndex], 409, 'insufficient_quantity')
  assert.equal(receipt.replayed, false)
  assert.equal(receipt.authorizedQuantity, '8')
  assert.equal(receipt.reservationIds.length, 1)
  const unchanged = { authorizations: 1, reserves: 1, reserved: '8', movements: 1, physical: '10' }
  assert.deepEqual(await totals(), unchanged)
  const visible = expect(await request('GET', '/inventory?locationId=' + fixture.location, chief), 200)[0]
  assert.equal(visible.availableQuantity, '2')
  assert.equal(visible.physicalQuantity, '10')

  const authorization = receipt.startAuthorizationId
  const { confirmationToken: _, ...historical } = receipt
  assert.deepEqual(expect(await send(winner, key), 200), { ...historical, replayed: true })
  expect(await send(winner, key, authorization), 409, 'idempotency_mismatch')
  expect(await send(winner), 409, 'version_stale')
  const freshKey = randomUUID()
  const fresh = expect(await send(winner, freshKey, authorization), 200)
  const { confirmationToken: newToken, ...freshHistory } = fresh
  assert.notEqual(newToken, receipt.confirmationToken)
  assert.deepEqual(freshHistory, { ...historical, authorizedAt: fresh.authorizedAt })
  assert.ok(Date.parse(fresh.authorizedAt) >= Date.parse(receipt.authorizedAt))
  assert.deepEqual(expect(await send(winner, freshKey, authorization), 200), { ...freshHistory, replayed: true })
  assert.deepEqual(await totals(), unchanged)

  const hold = randomUUID()
  await verifyQuality(fixture.position, null, 'isolation', async () => {
    await owner.query("INSERT INTO quality_holds (org_id,id,position_id,reason) VALUES ($1,$2,$3,'isolation')", [org, hold, fixture.position])
  })
  expect(await send(winner, randomUUID(), authorization), 409, 'quality_restricted')
  expect(await confirm(winner, freshKey, fresh), 409, 'quality_restricted')
  assert.deepEqual(expect(await send(winner, key), 200), { ...historical, replayed: true })
  assert.deepEqual(await totals(), unchanged)
  // Advance only this synthetic lot past expiry while the independent hold and reserve remain.
  await verifyQuality(fixture.position, 'isolation', 'expired', async () => {
    await owner.query('UPDATE lots SET original_expires_at=statement_timestamp() WHERE id=$1', [fixture.lot])
  })
  expect(await confirm(winner, freshKey, fresh), 409, 'quality_restricted')
  assert.deepEqual(await totals(), unchanged)
  await owner.query('UPDATE lots SET original_expires_at=NULL WHERE id=$1', [fixture.lot])
  assert.equal(expect(await request('GET', '/inventory?locationId=' + fixture.location, chief), 200)[0].qualityReason, 'isolation')
  await owner.query('DELETE FROM quality_holds WHERE id=$1', [hold])

  const confirmationKey = randomUUID()
  expect(await confirm(winner, freshKey, fresh, confirmationKey, true), 409, 'start_confirmation_pending')
  assert.deepEqual(await totals(), unchanged)

  // Make the first grant expire without delaying the synthetic test.
  await owner.query(`UPDATE command_idempotency
    SET response=jsonb_set(response, '{authorizedAt}', to_jsonb((clock_timestamp() - interval '2 minutes')::text))
    WHERE (org_id,operation,request_id)=($1,'critical_start',$2)`, [org, key])
  const expiredConfirmationKey = randomUUID()
  const absent = expect(await confirm(winner, key, receipt, expiredConfirmationKey, true), 404, 'not_found')
  // Even if the clock lets the old grant through again, a delayed original cannot pass the closed key.
  await owner.query(`UPDATE command_idempotency
    SET response=jsonb_set(response, '{authorizedAt}', to_jsonb($3::text))
    WHERE (org_id,operation,request_id)=($1,'critical_start',$2)`, [org, key, receipt.authorizedAt])
  assert.deepEqual(expect(await confirm(winner, key, receipt, expiredConfirmationKey), 404, 'not_found'),
    absent)
  assert.equal((await owner.query('SELECT used_at FROM start_authorizations WHERE id=$1', [authorization])).rows[0].used_at, null)
  const reading = {
    versionId: winner.version, startAuthorizationId: authorization, measurementId: randomUUID(), lotId: fixture.lot,
    parameter: 'Вязкость', value: '0.0100', unit: 'Па·с', sampleContext: { method: 'synthetic' },
    occurredAt: new Date().toISOString(),
  }
  const record = (input: object, key = randomUUID(), access = operator) =>
    request('POST', '/operations/' + winner.operation + '/measurements', { ...access, 'idempotency-key': key }, input)
  const read = (access?: Headers, operation = winner.operation) =>
    request('GET', '/operations/' + operation + '/measurements', access)
  const missing = expect(await read(chief, randomUUID()), 404, 'not_found')
  assert.deepEqual(expect(await read(operator), 404, 'not_found'), missing)
  expect(await record(reading), 409, 'version_stale')
  const inputsPath = '/operations/' + winner.operation + '/mixing-inputs'
  const bases = (path: string, access = operator) => request('GET', path + '/remaining-bases', access)
  type Draw = { handlingUnitId: string; eventId: string; remainingObserved: string; unit: string }
  async function checkBases(path: string, receipt: Draw & { operationId: string; versionId: string; startAuthorizationId: string },
    missingConfirmationHandlingUnitIds: string[], ...others: Draw[]) {
    const response = await bases(path)
    assert.equal(response.headers['cache-control'], 'no-store')
    const { operationId, versionId, startAuthorizationId } = receipt
    const sources = [receipt, ...others].map(({ handlingUnitId, eventId, remainingObserved, unit }) =>
      ({ handlingUnitId, eventId, remainingObserved, unit })).sort((a, b) => a.handlingUnitId.localeCompare(b.handlingUnitId))
    assert.deepEqual(expect(response, 200), { operationId, versionId, startAuthorizationId, sources, missingConfirmationHandlingUnitIds })
  }
  expect(await bases(inputsPath), 404, 'not_found')
  const observation = { versionId: winner.version, reservationId: receipt.reservationIds[0], unit: 'kg',
    quantity: '7.1250', remainingObserved: '2.7', lossObserved: '0.125' }
  const preview = (body: object, actor = operator) => request('POST', inputsPath + '/preview', actor, body)
  expect(await request('GET', inputsPath, operator), 404, 'not_found')
  expect(await preview(observation), 404, 'not_found')
  const started = expect(await confirm(winner, freshKey, fresh, confirmationKey), 200)
  // Legacy recipe: missing preparationRequired must not be interpreted as false.
  const unknown = expect(await request('POST', '/operations/' + winner.operation + '/mixing-submissions',
    { ...operator, 'idempotency-key': randomUUID() },
    { versionId: winner.version, startAuthorizationId: started.startAuthorizationId }), 409, 'invalid_request')
  assert.match(unknown.message, /подготовки/)
  expect(await request('POST', '/operations/' + winner.operation + '/mixing-preparations',
    { ...operator, 'idempotency-key': randomUUID() }, preparationInput(winner.version, started, fixture.item)),
  409, 'invalid_request')
  assert.equal(started.replayed, false)
  assert.equal(started.startAuthorizationId, authorization)
  assert.deepEqual(expect(await confirm(winner, freshKey, fresh, confirmationKey, true), 200), { ...started, replayed: true })
  expect(await confirm(winner, freshKey, fresh), 409, 'version_stale')
  expect(await confirm(winner, freshKey, fresh, confirmationKey, true, otherOperator), 404, 'not_found')
  expect(await reassign(winner), 409, 'version_stale')
  const { rows: [fact] } = await owner.query(`SELECT a.employee_id, a.used_at=$4::timestamptz AS exact_start,
    (SELECT count(*)::int FROM security_audit WHERE org_id=$1 AND actor_id=$3
      AND action='critical_start_confirmed' AND detail->>'startAuthorizationId'=$2::uuid::text) AS confirmations,
    (SELECT detail->>'startedAt' FROM security_audit WHERE org_id=$1 AND action='critical_start_confirmed'
      AND detail->>'startAuthorizationId'=$2::uuid::text) AS audited
    FROM start_authorizations a WHERE (a.org_id,a.id)=($1,$2)`, [org, authorization, receiver, started.startedAt])
  assert.deepEqual([fact.employee_id, fact.exact_start, fact.audited, fact.confirmations], [receiver, true, started.startedAt, 1])
  expect(await send(winner, randomUUID(), authorization), 409, 'version_stale')
  expect(await send(winner), 409, 'version_stale')
  assert.deepEqual(await totals(), unchanged)
  const list = expect(await request('GET', inputsPath, operator), 200)
  assert.equal(list.sources.length, 1)
  const [source] = list.sources
  assert.deepEqual([source.lotId, source.packageCode, source.positionId, source.reservationId, source.unit,
    source.physicalQuantity, source.reservedRemaining, source.eligible],
  [fixture.lot, 'T03-10', fixture.position, observation.reservationId, 'kg', '10', '8', true])
  const calculated = expect(await preview(observation), 200)
  assert.deepEqual(calculated, { previewOnly: true, operationId: winner.operation, orderId: winner.order,
    versionId: winner.version, authorId: receiver, source, quantity: '7.1250', remainingObserved: '2.7',
    lossObserved: '0.125', calculatedRemaining: '2.875', unexplained: '0.05' })
  assert.deepEqual(expect(await preview(observation), 200), calculated)
  assert.equal(expect(await preview({ ...observation, quantity: '8', remainingObserved: '0', lossObserved: '2' }), 200).unexplained, '0')
  assert.equal(expect(await preview({ ...observation, remainingObserved: '2.750000000000000001' }), 200).unexplained,
    '-0.000000000000000001')
  for (const change of [{ unit: 'g' }, { reservationId: randomUUID() }, { versionId: randomUUID() }]) {
    expect(await preview({ ...observation, ...change }), 409, 'version_stale')
  }
  for (const change of [{ authorId: author }, { quantity: '0' }, { lossObserved: '-1' }, { remainingObserved: null }]) {
    expect(await preview({ ...observation, ...change }), 400)
  }
  expect(await preview({ ...observation, quantity: '8.000000000000000001' }), 409, 'quantity_exceeds_authorization')
  for (const access of [chief, otherOperator, readers.master, readers.foreignChief, readers.teammate]) {
    expect(await request('GET', inputsPath, access), 403)
    expect(await preview(observation, access), 403)
  }
  await owner.query("INSERT INTO quality_holds (org_id,id,position_id,reason) VALUES ($1,$2,$3,'isolation')", [org, hold, fixture.position])
  expect(await preview(observation), 409, 'quality_restricted')
  await owner.query('DELETE FROM quality_holds WHERE id=$1', [hold])
  assert.deepEqual(await totals(), unchanged)
  console.log('Mixing balance preview: exact package discrepancy, no consumption or reserve change.')
  const absentReadings = ['mixing_indicators', 'suspension_mass']
  const emptyReview = { hasMissingConsumptionFact: true, reviewGaps: [...absentReadings, 'no_consumption'],
    consumptionReview: { missingConsumptionItemIds: [fixture.item] } }
  async function checkReview(operation: typeof winner.operation, gaps: string[]) {
    for (const access of [chief, readers.master]) {
      const response = await read(access, operation)
      assert.equal(response.headers['cache-control'], 'no-store')
      const journal = expect(response, 200)
      assert.equal(journal.operationStatus, 'Операция не закрыта')
      assert.deepEqual(journal.reviewGaps, gaps)
      if (gaps.includes('ambiguous_consumption')) assert.equal(journal.consumptionReview.latestDraws, undefined)
      assert.equal(journal.startAuthorizationId, undefined)
      assert.equal(journal.missingConfirmationHandlingUnitIds, undefined)
    }
  }
  const noIndicators = { latestMeasurementIds: {}, missingMixingIndicators: ['viscosity', 'density', 'grind_fineness', 'dry_solids_fraction'] }
  const open = { ...noIndicators, requirementsVersionId: winner.version, operationId: winner.operation, versionId: winner.version, operationStatus: 'Операция не закрыта' }
  const operatorFields = { resubmissionRequired: false, startAuthorizationId: authorization, indicatorUnits: { viscosity: 'Па·с', density: 'г/см³' } }
  const initialJournal = expect(await read(operator), 200)
  assert.match(initialJournal.snapshot, /^[a-f0-9]{64}$/)
  assert.deepEqual(initialJournal, { ...open, ...operatorFields, snapshot: initialJournal.snapshot, measurements: [] })
  reading.occurredAt = started.startedAt
  const measurementKey = randomUUID()
  expect(await record(reading, measurementKey, chief), 403, 'permission_denied')
  expect(await record({ ...reading, authorId: replacement }), 400)
  expect(await record({ ...reading, value: '' }), 400)
  expect(await record({ ...reading, versionId: randomUUID() }), 409, 'version_stale')
  expect(await record({ ...reading, startAuthorizationId: randomUUID() }), 409, 'version_stale')
  expect(await record({ ...reading, lotId: fixture.lotB }), 409, 'version_stale')
  expect(await record({ ...reading, occurredAt: new Date(0).toISOString() }), 400, 'invalid_request')
  expect(await record({ ...reading, occurredAt: oneMicrosecondBefore(started.startedAt) }, measurementKey), 400, 'invalid_request')
  const future = new Date(Date.parse(started.startedAt) + 86_400_000).toISOString()
  expect(await record({ ...reading, occurredAt: future }, measurementKey), 400, 'invalid_request')
  const saved = await Promise.all([record(reading, measurementKey), record(reading, measurementKey)])
  const receipts = saved.map(response => expect(response, 201))
  const original = receipts.find(row => !row.replayed)
  assert.ok(original)
  assert.equal(original.authorId, receiver)
  assert.equal(original.occurredAt, started.startedAt)
  assert.deepEqual(receipts.find(row => row.replayed), { ...original, replayed: true })
  expect(await record(reading, measurementKey, otherOperator), 403, 'permission_denied')
  expect(await record({ ...reading, value: '2' }, measurementKey), 409, 'idempotency_mismatch')
  expect(await record({ ...reading, value: '2' }), 409, 'idempotency_mismatch')
  const facts = await owner.query(`SELECT m.*, m.occurred_at=$2::timestamptz AS exact_time, e.author_id, e.original, e.original_hash, p.status
    FROM measurements m JOIN server_events e USING (org_id,event_id) JOIN event_processing p USING (event_id)
    WHERE m.org_id=$1`, [org, started.startedAt])
  assert.equal(facts.rowCount, 1)
  const measurement = facts.rows[0]
  assert.deepEqual([measurement.author_id, measurement.authorization_id, measurement.lot_id, measurement.original_value,
    measurement.sample_context, measurement.exact_time, measurement.status, measurement.event_id],
  [receiver, authorization, fixture.lot, reading.value, reading.sampleContext, true, 'applied', original.eventId])
  assert.deepEqual(measurement.original_hash, hashSecret(measurement.original))
  assert.equal(JSON.parse(measurement.original).occurredAt, started.startedAt)
  assert.equal(JSON.parse(measurement.original).payload.measurementId, reading.measurementId)
  assert.equal((await owner.query("SELECT 1 FROM server_events WHERE org_id=$1 AND kind='measurement_recorded'", [org])).rowCount, 1)
  assert.equal((await owner.query("SELECT 1 FROM security_audit WHERE org_id=$1 AND actor_id=$2 AND action='measurement_recorded'",
    [org, receiver])).rowCount, 1)
  assert.deepEqual(await totals(), unchanged)
  console.log('C2.1.10: concurrent replay stores one original measurement, one event and one audit entry without stock changes.')
  console.log('T03: one reserve 8/10 kg, available 2 kg; replay historical, revalidation reuses reserve; quality change and used marker block restart.')

  async function inboundPosition(lot: string, code: string, quantity: number) {
    return transaction(owner, async tx => {
      const [id, position] = Array.from({ length: 2 }, randomUUID)
      await tx.query("INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,$4,'package')", [org, id, lot, code])
      await tx.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
        VALUES ($1,$2,$3,$4,$5,$6)`, [org, position, lot, id, fixture.location, quantity])
      await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,supplier,arrived_at)
        VALUES ($1,$2,$3,$4,'inventory_inbound',$5,'Test',clock_timestamp())`,
      [org, randomUUID(), position, fixture.action, quantity])
      return position
    })
  }

  // A needs 4 kg from two available positions, B needs 3 kg and initially has 1 kg.
  const secondA = await inboundPosition(fixture.lot, 'T03-A-2', 2)
  const firstB = await inboundPosition(fixture.lotB, 'T03-B-1', 1)
  const effects = async () => (await owner.query(`
    SELECT (SELECT jsonb_agg(a ORDER BY a.id) FROM start_authorizations a WHERE a.org_id=$1) AS authorizations,
      (SELECT jsonb_agg(p ORDER BY p.id) FROM stock_positions p WHERE p.org_id=$1) AS positions,
      (SELECT jsonb_agg(r ORDER BY r.id) FROM reservations r WHERE r.org_id=$1) AS reserves,
      (SELECT jsonb_agg(m ORDER BY m.id) FROM stock_movements m WHERE m.org_id=$1) AS movements`, [org])).rows[0]
  const before = await effects()
  const contenders = [kitA, kitB]
  for (const batch of contenders) {
    expect(await send(batch), 409, 'insufficient_quantity')
    assert.deepEqual(await effects(), before)
  }

  const secondB = await inboundPosition(fixture.lotB, 'T03-B-2', 2)
  const replenished = await effects()
  const kitKeys = [randomUUID(), randomUUID()]
  const replies = await Promise.all(contenders.map((batch, i) => send(batch, kitKeys[i])))
  assert.deepEqual(replies.map(r => r.statusCode).sort(), [200, 409])
  const kitWinner = replies.findIndex(r => r.statusCode === 200)
  expect(replies[1 - kitWinner], 409, 'insufficient_quantity')
  const multiMaterial = contenders[kitWinner]
  const multiKey = kitKeys[kitWinner]
  const complete = expect(replies[kitWinner], 200)
  assert.equal(complete.replayed, false)
  const { rows: lines } = await owner.query(`
    SELECT id,position_id,remaining::text AS quantity FROM reservations
    WHERE (org_id,authorization_id)=($1,$2)`, [org, complete.startAuthorizationId])
  assert.deepEqual(lines.map(line => line.id).sort(), [...complete.reservationIds].sort())
  assert.deepEqual(new Map(lines.map(line => [line.position_id, line.quantity])), new Map([
    [fixture.position, '2'], [secondA, '2'], [firstB, '1'], [secondB, '2'],
  ]))
  expect(await preview({ ...observation, reservationId: complete.reservationIds[0] }), 409, 'version_stale')
  const finished = await effects()
  assert.equal(finished.authorizations.length, replenished.authorizations.length + 1)
  assert.equal(finished.reserves.length, replenished.reserves.length + 4)
  assert.deepEqual(finished.movements, replenished.movements)
  assert.deepEqual(finished.positions, replenished.positions)
  assert.deepEqual((await owner.query(`
    SELECT id, operation_id, order_id, order_version_id, employee_id FROM start_authorizations
    WHERE org_id=$1 AND operation_id IN ($2,$3)`, [org, kitA.operation, kitB.operation])).rows,
  [{ id: complete.startAuthorizationId, operation_id: multiMaterial.operation, order_id: multiMaterial.order,
    order_version_id: multiMaterial.version, employee_id: receiver }])
  assert.deepEqual((await owner.query(`
    SELECT p.id FROM stock_positions p LEFT JOIN reservations r ON (r.org_id,r.position_id)=(p.org_id,p.id)
    WHERE p.org_id=$1 AND p.id=ANY($2::uuid[]) GROUP BY p.id,p.physical_quantity
    HAVING p.physical_quantity < 0 OR p.physical_quantity <> coalesce(sum(r.remaining),0)`,
  [org, [fixture.position, secondA, firstB, secondB]])).rows, [])
  console.log('T03: two competing orders, one complete 4+3 kg kit across four positions, no debit or overbooking.')
  const missingPath = (operation: string) => '/operations/' + operation + '/mixing-inputs/missing-consumption'
  const checkComponents = async (batch: typeof multiMaterial, ids: string[]) => {
    for (const access of [chief, readers.master]) {
      const response = await request('GET', missingPath(batch.operation), access)
      assert.equal(response.headers['cache-control'], 'no-store')
      assert.deepEqual(expect(response, 200), {
        operationId: batch.operation, versionId: batch.version, missingConsumptionItemIds: [...ids].sort(),
      })
    }
  }
  expect(await request('GET', missingPath(multiMaterial.operation), chief), 404)
  expect(await confirm(multiMaterial, multiKey, complete), 200)
  for (const access of [readers.outsideMaster, readers.foreignChief]) {
    expect(await request('GET', missingPath(multiMaterial.operation), access), 404)
  }
  for (const access of [operator, readers.tech, readers.qa, readers.warehouse]) {
    expect(await request('GET', missingPath(multiMaterial.operation), access), 403)
  }
  const losingOperation = fixture.operations[1-winningIndex]
  await inboundPosition(fixture.lot, 'T03-after-multi', 8)
  const preReplacementKey = randomUUID()
  const preReplacementGrant = expect(await send(losingOperation, preReplacementKey), 200)
  const beforeReplacement = await effects()
  await verifyAssignments(losingOperation.operation, async () => {
    expect(await reassign(losingOperation), 200)
  })
  expect(await confirm(losingOperation, preReplacementKey, preReplacementGrant), 403, 'permission_denied')
  assert.deepEqual(await effects(), beforeReplacement)
  const { measurementId, parameter, value, unit, sampleContext, lotId } = reading
  const expected = { ...open, measurements: [{ measurementId, parameter, value, unit, sampleContext, lotId,
    corrections: [], isLatestForParameter: true, authorId: receiver, occurredAt: measurement.occurred_at.toISOString() }] }
  async function checkRead(access: Headers) {
    const response = await read(access)
    const result = expect(response, 200)
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.equal(result.measurements.length, 1)
    result.measurements[0].occurredAt = new Date(result.measurements[0].occurredAt).toISOString()
    assert.deepEqual(result, access === operator || access === readers.teammate
      ? { ...expected, ...operatorFields, snapshot: result.snapshot } : { ...expected, ...emptyReview })
  }
  expect(await read(), 401)
  for (const access of [operator, chief, readers.master]) await checkRead(access)
  for (const access of [readers.foreignChief, readers.outsideMaster, otherOperator, readers.teammate]) {
    assert.deepEqual(expect(await read(access), 404, 'not_found'), missing)
  }
  for (const access of [readers.tech, readers.qa, readers.warehouse]) expect(await read(access), 403)

  // Simulate an observation whose processing has not been confirmed. Keep the original intact.
  await owner.query("UPDATE event_processing SET status='waiting_dependency',reason_code='dependency_missing' WHERE event_id=$1",
    [original.eventId])
  assert.deepEqual(expect(await read(chief), 200), { ...open, ...emptyReview, measurements: [] })
  await owner.query("UPDATE event_processing SET status='applied',reason_code=NULL WHERE event_id=$1", [original.eventId])

  // Synthetic history only. The production command above still refuses replacement after start.
  await owner.query(`INSERT INTO operation_assignments
    (org_id,order_id,order_version_id,operation_id,crew_employee_ids,author_id,revision)
    SELECT org_id,order_id,order_version_id,id,$3,$4,2 FROM operations WHERE (org_id,id)=($1,$2)`,
  [org, winner.operation, [receiver, replacement], author])
  assert.equal(expect(await preview(observation, readers.teammate), 200).authorId, replacement)
  const correct = (body: object, key = randomUUID(), access = operator) =>
    request('POST', '/operations/' + winner.operation + '/measurements/corrections',
      { ...access, 'idempotency-key': key }, body)
  const correction = { measurementId, oldValue: value, newValue: '0.0105', reason: 'Исправлена опечатка',
    occurredAt: new Date().toISOString() }
  expect(await correct(correction, randomUUID(), readers.teammate), 404, 'not_found')
  for (const actor of [chief, readers.master, readers.qa, readers.tech]) expect(await correct(correction, randomUUID(), actor), 403)
  await checkRead(readers.teammate)
  await owner.query(`INSERT INTO operation_assignments
    (org_id,order_id,order_version_id,operation_id,employee_id,author_id,revision)
    SELECT org_id,order_id,order_version_id,id,$3,$4,3 FROM operations WHERE (org_id,id)=($1,$2)`,
  [org, winner.operation, replacement, author])
  assert.deepEqual(expect(await read(operator), 404, 'not_found'), missing)
  expect(await preview(observation), 403)
  expect(await bases(inputsPath), 403, 'permission_denied')
  expect(await correct(correction), 403)
  await checkRead(readers.teammate)
  await owner.query('DELETE FROM employee_workshops WHERE (org_id,employee_id,workshop_id)=($1,$2,$3)',
    [org, replacement, workshop])
  assert.deepEqual(expect(await read(readers.teammate), 404, 'not_found'), missing)
  expect(await preview(observation, readers.teammate), 403)
  await checkRead(chief)
  assert.deepEqual(await effects(), beforeReplacement)
  console.log('A4.5: open batch measurements follow current assignment, crew, workshop and organization.')
  console.log('T03 actual start: early recovery waits, final absence closes the key, one confirmation is applied, quality blocks it, and reassignment preserves the reserve.')
  console.log('T03 multi-material: missing B leaves authorizations, reserves and movements intact; after replenishment, A reserves 4 kg across two positions and B reserves 3 kg in full.')

  // T02 shares T03's 10 kg package. The other batch owns the remaining 2 kg.
  const consumption = { ...observation, quantity: '8.0000', lossObserved: '0', remainingObserved: '2.00',
    physicalActionId: randomUUID(), lotId: fixture.lot, positionId: fixture.position,
    handlingUnitId: source.handlingUnitId, occurredAt: new Date().toISOString() }
  const consume = (body: object, key = randomUUID(), access = operator) =>
    request('POST', inputsPath + '/consume', { ...access, 'idempotency-key': key }, body)
  expect(await consume(consumption), 403)
  await owner.query(`INSERT INTO operation_assignments
    (org_id,order_id,order_version_id,operation_id,employee_id,author_id,revision)
    SELECT org_id,order_id,order_version_id,id,$3,$4,4 FROM operations WHERE (org_id,id)=($1,$2)`,
  [org, winner.operation, receiver, author])
  // A later observation changes the projection, never the first recorded fact.
  const repeatedReading = { ...reading, measurementId: randomUUID(), value: '0.0120',
    occurredAt: new Date().toISOString().replace('Z', '000Z'), sampleContext: { method: 'synthetic', note: 'После корректировки' } }
  expect(await record(repeatedReading, randomUUID(), readers.master), 403, 'permission_denied')
  expect(await record(repeatedReading), 201)
  const density = { ...repeatedReading, measurementId: randomUUID(), parameter: 'Плотность', unit: 'г/см³', value: '1.2040' }
  expect(await record(density), 201)
  const delayed = { ...reading, measurementId: randomUUID(), occurredAt: oneMicrosecondBefore(repeatedReading.occurredAt) }
  expect(await record(delayed), 201)
  assert.deepEqual(expect(await record(reading, measurementKey), 201), { ...original, replayed: true })
  for (const access of [chief, readers.master]) {
    const { measurements } = expect(await read(access), 200)
    assert.equal(measurements.length, 4)
    for (const input of [reading, delayed, repeatedReading, density]) {
      const row = measurements.find((m: { measurementId: string }) => m.measurementId === input.measurementId)
      assert.equal(row.isLatestForParameter, input === repeatedReading || input === density)
      assert.deepEqual([row.parameter, row.value, row.unit, row.authorId, row.sampleContext],
        [input.parameter, input.value, input.unit, receiver, input.sampleContext])
    }
  }
  const firstOriginal = await owner.query('SELECT original,original_hash FROM server_events WHERE event_id=$1', [original.eventId])
  assert.deepEqual(firstOriginal.rows, [{ original: measurement.original, original_hash: measurement.original_hash }])
  assert.deepEqual(await effects(), beforeReplacement)
  console.log('Latest readings: history, delayed delivery, original replay, fresh supervisor and chief views.')

  const correctionKey = randomUUID()
  expect(await correct({ ...correction, reason: ' ' }), 400)
  expect(await correct({ ...correction, oldValue: '0.01' }), 409, 'version_stale')
  const fixed = expect(await correct(correction, correctionKey), 201)
  assert.equal(fixed.authorId, receiver)
  expect(await correct({ ...correction, newValue: '0.0106' }, correctionKey), 409, 'idempotency_mismatch')
  const followup = { ...correction, previousCorrectionId: fixed.correctionId, oldValue: correction.newValue,
    newValue: '0.0108', reason: 'Сверено с прибором', occurredAt: new Date().toISOString() }
  const competing = await Promise.all([correct(followup), correct({ ...followup, newValue: '0.0109' })])
  assert.deepEqual(competing.map(r => r.statusCode).sort(), [201, 409])
  const accepted = expect(competing.find(r => r.statusCode === 201)!, 201)
  expect(competing.find(r => r.statusCode === 409)!, 409, 'version_stale')
  const finalValue = competing[0].statusCode === 201 ? followup.newValue : '0.0109'
  assert.deepEqual(expect(await correct(correction, correctionKey), 201), { ...fixed, replayed: true })
  const updatedReadings = expect(await read(readers.master), 200).measurements
  assert.equal(updatedReadings.length, 4)
  const corrected = updatedReadings.find((m: { measurementId: string }) => m.measurementId === measurementId)
  assert.equal(corrected.isLatestForParameter, false)
  assert.equal(corrected.value, finalValue)
  assert.deepEqual(corrected.corrections.map((c: Record<string, unknown>) => [c.correctionId, c.previousCorrectionId, c.oldValue, c.newValue, c.reason, c.authorId]), [
    [fixed.correctionId, null, value, correction.newValue, correction.reason, receiver],
    [accepted.correctionId, fixed.correctionId, correction.newValue, finalValue, followup.reason, receiver],
  ])
  const proof = await owner.query('SELECT original,original_hash FROM server_events WHERE event_id=$1', [original.eventId])
  assert.deepEqual(proof.rows, firstOriginal.rows)
  const changes = await owner.query(`SELECT e.original,e.original_hash FROM server_events e
    JOIN measurement_corrections c USING (org_id,event_id) WHERE c.measurement_id=$1`, [measurementId])
  assert.equal(changes.rowCount, 2)
  for (const row of changes.rows) assert.deepEqual(row.original_hash, hashSecret(row.original))
  assert.deepEqual(await effects(), beforeReplacement)
  console.log('§24.3: own corrections, historical replay, two competing updates, original and reserve preserved.')

  const coded = { ...repeatedReading, parameter: 'Переименован', measurementId: randomUUID(), mixingIndicator: 'viscosity' }
  for (const mixingIndicator of ['other', 'dry_solids_fraction', 'density']) {
    expect(await record({ ...coded, mixingIndicator }), 400, 'invalid_request')
  }
  const codedKey = randomUUID()
  const savedReading = expect(await record(coded, codedKey), 201)
  assert.deepEqual(expect(await record(coded, codedKey), 201), { ...savedReading, replayed: true })
  expect(await record({ ...coded, mixingIndicator: 'density' }, codedKey), 409, 'idempotency_mismatch')
  const byCriterion = { ...density, parameter: coded.parameter, measurementId: randomUUID(), mixingIndicator: 'density' }
  expect(await record(byCriterion), 201)
  const { measurements: journal, latestMeasurementIds, missingMixingIndicators } = expect(await read(chief), 200)
  assert.deepEqual(latestMeasurementIds, { viscosity: coded.measurementId, density: byCriterion.measurementId })
  assert.deepEqual(missingMixingIndicators, ['grind_fineness', 'dry_solids_fraction'])
  assert.equal(journal.filter((m: typeof coded & { isLatestForParameter: boolean }) =>
    m.parameter === coded.parameter && m.isLatestForParameter).length, 1)
  assert.equal(journal.length, 6)
  for (const input of [coded, byCriterion]) {
    const row = journal.find((m: { measurementId: string }) => m.measurementId === input.measurementId)
    assert.equal(row.mixingIndicator, input.mixingIndicator)
  }
  assert.deepEqual(journal.find((m: { measurementId: string }) => m.measurementId === measurementId), corrected)
  const codedEvent = (await owner.query('SELECT original,original_hash FROM server_events WHERE event_id=$1', [savedReading.eventId])).rows[0]
  assert.equal(JSON.parse(codedEvent.original).payload.mixingIndicator, coded.mixingIndicator)
  assert.deepEqual(codedEvent.original_hash, hashSecret(codedEvent.original))
  assert.deepEqual(await effects(), beforeReplacement)

  const renamed = { ...coded, measurementId: randomUUID(), parameter: 'Новое название', occurredAt: new Date().toISOString() }
  expect(await record(renamed), 201)
  expect(await record({ ...coded, measurementId: randomUUID(), occurredAt: oneMicrosecondBefore(coded.occurredAt) }), 201)
  const fix = { ...correction, oldValue: coded.value, occurredAt: new Date().toISOString() }
  expect(await correct({ ...fix, measurementId: coded.measurementId }), 201)
  // The new reading has the same value as the one previously seen by the chief.
  const reviewed = expect(await read(readers.master), 200)
  assert.deepEqual(expect(await read(chief), 200), reviewed)
  assert.notEqual(reviewed.latestMeasurementIds.viscosity, latestMeasurementIds.viscosity)
  assert.equal(reviewed.latestMeasurementIds.viscosity, renamed.measurementId)
  const reviewedRow = reviewed.measurements.find((m: { measurementId: string }) => m.measurementId === renamed.measurementId)
  assert.equal(reviewedRow.value, coded.value)
  assert.deepEqual(reviewedRow.corrections, [])
  const edit = { ...fix, measurementId: renamed.measurementId }
  const editKey = randomUUID()
  const firstEdit = expect(await correct(edit, editKey), 201)
  const view = expect(await read(readers.master), 200)
  assert.deepEqual(view.latestMeasurementIds, { viscosity: renamed.measurementId, density: byCriterion.measurementId })
  assert.deepEqual(view.missingMixingIndicators, missingMixingIndicators)
  const latest = view.measurements.find((m: { measurementId: string }) => m.measurementId === view.latestMeasurementIds.viscosity)
  assert.deepEqual([latest.value, latest.authorId, latest.corrections[0].authorId], [fix.newValue, receiver, receiver])
  assert.deepEqual(expect(await read(chief), 200), view)
  assert.equal(latest.corrections[0].correctionId, firstEdit.correctionId)

  // Returning to the reviewed value does not return to the reviewed revision.
  const restore = { ...edit, previousCorrectionId: firstEdit.correctionId, oldValue: edit.newValue,
    newValue: renamed.value, reason: 'Сверено с исходной записью', occurredAt: new Date().toISOString() }
  for (const access of [chief, readers.master]) expect(await correct(restore, randomUUID(), access), 403, 'permission_denied')
  const restored = expect(await correct(restore), 201)
  assert.deepEqual(expect(await correct(edit, editKey), 201), { ...firstEdit, replayed: true })
  const current = expect(await read(chief), 200)
  assert.deepEqual(expect(await read(readers.master), 200), current)
  assert.deepEqual(current.latestMeasurementIds, reviewed.latestMeasurementIds)
  assert.deepEqual(current.missingMixingIndicators, reviewed.missingMixingIndicators)
  assert.equal(current.operationStatus, 'Операция не закрыта')
  const currentRow = current.measurements.find((m: { measurementId: string }) => m.measurementId === renamed.measurementId)
  assert.deepEqual(currentRow, { ...reviewedRow, corrections: currentRow.corrections })
  assert.deepEqual(currentRow.corrections.map((c: Record<string, unknown>) =>
    [c.correctionId, c.previousCorrectionId, c.newValue, c.authorId]), [
    [firstEdit.correctionId, null, edit.newValue, receiver],
    [restored.correctionId, firstEdit.correctionId, reviewedRow.value, receiver],
  ])
  assert.deepEqual(expect(await read(readers.outsideMaster), 404, 'not_found'), missing)
  assert.deepEqual(await effects(), beforeReplacement)
  console.log('§10 freshness: same value, new measurement ID, two correction revisions, authorized readers agree.')

  // §10: a mass observation is not a fifth control indicator. Identical labels can have different purposes.
  const unmarked = { measurementId: randomUUID(), versionId: winner.version, startAuthorizationId: authorization,
    occurredAt: started.startedAt, parameter: 'Масса суспензии', value: '7.000', unit: 'kg', sampleContext: {} }
  expect(await record(unmarked), 201)
  assert.equal(expect(await read(chief), 200).suspensionMassMeasurementId, undefined)
  const mass = { ...unmarked, measurementId: randomUUID(), measurementPurpose: 'suspension_mass', value: '7.120000000000000001' }
  for (const change of [{ value: '-1' }, { value: '0.00' }, { unit: 'л' }, { lotId: fixture.lot }, { mixingIndicator: 'density' }, { measurementPurpose: 'other' }]) {
    expect(await record({ ...mass, ...change }), 400)
  }
  expect(await record(mass, randomUUID(), readers.master), 403)
  expect(await record({ ...mass, versionId: multiMaterial.version }), 409, 'version_stale')
  expect(await record({ ...mass, startAuthorizationId: complete.startAuthorizationId }), 409, 'version_stale')
  const massKey = randomUUID()
  const massReceipt = expect(await record(mass, massKey), 201)
  expect(await record({ ...mass, measurementPurpose: undefined }, massKey), 409, 'idempotency_mismatch')
  assert.equal(expect(await read(readers.master), 200).suspensionMassMeasurementId, mass.measurementId)
  const newer = { ...mass, measurementId: randomUUID(), parameter: 'После смешения', occurredAt: new Date().toISOString() }
  const newerReceipt = expect(await record(newer), 201)
  const massEdit = { ...correction, measurementId: newer.measurementId, oldValue: newer.value, newValue: '7.1250',
    occurredAt: new Date().toISOString() }
  const editMassKey = randomUUID()
  const massCorrection = expect(await correct(massEdit, editMassKey), 201)
  assert.deepEqual(expect(await correct(massEdit, editMassKey), 201), { ...massCorrection, replayed: true })
  expect(await record({ ...unmarked, measurementId: randomUUID(), parameter: newer.parameter, occurredAt: new Date().toISOString() }), 201)
  assert.deepEqual(expect(await record(mass, massKey), 201), { ...massReceipt, replayed: true })
  const result = expect(await read(chief), 200)
  assert.deepEqual(expect(await read(readers.master), 200), result)
  assert.equal(result.suspensionMassMeasurementId, newer.measurementId)
  assert.deepEqual(result.reviewGaps, ['mixing_indicators', 'no_consumption'])
  assert.deepEqual(result.latestMeasurementIds, view.latestMeasurementIds)
  assert.deepEqual(result.missingMixingIndicators, view.missingMixingIndicators)
  const masses = result.measurements.filter((m: { measurementPurpose?: string }) => m.measurementPurpose === 'suspension_mass')
  assert.deepEqual(masses.map((m: { measurementId: string }) => m.measurementId), [mass.measurementId, newer.measurementId])
  assert.deepEqual([masses[1].value, masses[1].unit, masses[1].authorId, masses[1].corrections[0].authorId],
    [massEdit.newValue, 'kg', receiver, receiver])
  for (const [receipt, input] of [[massReceipt, mass], [newerReceipt, newer]]) {
    const { rows: [sourceMass] } = await owner.query('SELECT original,original_hash FROM server_events WHERE event_id=$1', [receipt.eventId])
    const { occurredAt, ...payload } = input
    const saved = JSON.parse(sourceMass.original)
    assert.deepEqual([saved.authorId, saved.occurredAt, saved.payload], [receiver, occurredAt, { ...payload, operationId: winner.operation }])
    assert.deepEqual(sourceMass.original_hash, hashSecret(sourceMass.original))
  }
  assert.deepEqual(await effects(), beforeReplacement)
  console.log('§10 suspension mass: explicit purpose, correction, replay, four indicators and stock unchanged.')

  const legacySnapshot = async () => (await owner.query('SELECT snapshot FROM production_order_versions WHERE id=$1',
    [multiMaterial.version])).rows[0].snapshot
  const prior = await legacySnapshot()
  assert.equal(prior.plan.requirements.targets[0].mixingIndicator, undefined)
  assert.deepEqual(expect(await read(operator, multiMaterial.operation), 200).indicatorUnits, {})
  assert.deepEqual(expect(await read(chief, multiMaterial.operation), 200), { ...open, ...emptyReview,
    consumptionReview: { missingConsumptionItemIds: [fixture.item, fixture.itemB].sort() },
    operationId: multiMaterial.operation, versionId: multiMaterial.version, requirementsVersionId: multiMaterial.version, measurements: [] })
  assert.deepEqual(await legacySnapshot(), prior)
  assert.deepEqual(await effects(), beforeReplacement)

  const ledger = async () => (await owner.query(`
    SELECT trim_scale(p.physical_quantity)::text AS physical,trim_scale(r.remaining)::text AS remaining,trim_scale(r.quantity)::text AS initial,
      (SELECT trim_scale(sum(remaining))::text FROM reservations WHERE position_id=p.id AND id<>r.id) AS other,
      (SELECT count(*)::int FROM server_events WHERE org_id=$1 AND kind='material_consumed') AS facts,
      (SELECT count(*)::int FROM stock_movements WHERE position_id=p.id AND kind='consumption') AS movements,
      (SELECT count(*)::int FROM security_audit WHERE org_id=$1 AND action='material_consumed') AS audits,
      (SELECT count(*)::int FROM command_idempotency WHERE org_id=$1 AND operation='material_consumed') AS receipts
    FROM stock_positions p JOIN reservations r ON r.position_id=p.id WHERE r.org_id=$1 AND r.id=$2`,
  [org, observation.reservationId])).rows[0]
  const unspent = await ledger()
  assert.deepEqual(unspent, { physical: '10', remaining: '8', initial: '8', other: '2', facts: 0, movements: 0, audits: 0, receipts: 0 })
  expect(await consume(consumption, randomUUID(), chief), 403)
  expect(await consume({ ...consumption, authorId: author }), 400)
  expect(await consume({ ...consumption, occurredAt: oneMicrosecondBefore(started.startedAt) }), 400, 'invalid_request')
  for (const change of [{ unit: 'g' }, { lotId: fixture.lotB }, { positionId: secondA }, { handlingUnitId: randomUUID() },
    { versionId: randomUUID() }, { reservationId: complete.reservationIds[0] }, { quantity: '7', remainingObserved: '3' },
    { lossObserved: '1', remainingObserved: '1' }, { remainingObserved: '2.000000000000000001' }]) {
    expect(await consume({ ...consumption, ...change }), 409)
  }
  expect(await preview({ ...observation, quantity: '8', remainingObserved: '2', lossObserved: '0' }), 200)
  await owner.query("INSERT INTO quality_holds (org_id,id,position_id,reason) VALUES ($1,$2,$3,'isolation')", [org, hold, fixture.position])
  expect(await consume(consumption), 409, 'quality_restricted')
  await owner.query('DELETE FROM quality_holds WHERE id=$1', [hold])
  assert.deepEqual(await ledger(), unspent)

  // Fail the last write, after the audit, in the isolated test database.
  const firstKey = randomUUID()
  await owner.query(`ALTER TABLE command_idempotency ADD CONSTRAINT test_receipt_failure
    CHECK (operation <> 'material_consumed')`)
  try {
    expect(await consume(consumption, firstKey), 503, 'storage_unavailable')
    assert.deepEqual(await ledger(), unspent)
  } finally {
    await owner.query('ALTER TABLE command_idempotency DROP CONSTRAINT test_receipt_failure')
  }

  // Two started mixes share one package. Both previews see 10 kg, but each owns its own reserve.
  const sharedPath = '/operations/' + multiMaterial.operation + '/mixing-inputs'
  const shared = lines.find(line => line.position_id === fixture.position)!
  const draw = { versionId: multiMaterial.version, reservationId: shared.id, unit: 'kg',
    quantity: '1.250', remainingObserved: '8.750', lossObserved: '0' }
  const calculate = (input: typeof draw) => request('POST', sharedPath + '/preview', operator, input)
  const initial = expect(await calculate(draw), 200)
  assert.deepEqual([initial.previewOnly, initial.unexplained, initial.source.physicalQuantity,
    initial.source.reservedRemaining, initial.source.handlingUnitId], [true, '0', '10', '2', source.handlingUnitId])

  const attempts = [{ body: consumption, key: firstKey },
    { body: { ...consumption, physicalActionId: randomUUID() }, key: randomUUID() }]
  const responses = await Promise.all(attempts.map(({ body, key }) => consume(body, key)))
  const index = responses.findIndex(response => response.statusCode === 201)
  assert.ok(index >= 0, responses.map(response => response.body).join())
  expect(responses[1-index], 409, 'version_stale')
  const applied = expect(responses[index], 201)
  const { body, key: appliedKey } = attempts[index]
  assert.deepEqual(await ledger(), { ...unspent, physical: '2', remaining: '0', facts: 1, movements: 1, audits: 1, receipts: 1 })
  assert.deepEqual(expect(await consume(body, appliedKey), 201), applied)
  assert.deepEqual(expect(await consume(body), 201), applied)
  expect(await consume(body, appliedKey, otherOperator), 403)
  expect(await consume({ ...body, quantity: '7' }, appliedKey), 409, 'idempotency_mismatch')
  const rejectedKeyForAction = randomUUID()
  const rejected = { ...body, remainingObserved: '3' }
  const changed = { ...rejected, physicalActionId: randomUUID(), quantity: '6' }
  for (const variant of [rejected, changed]) {
    const refusal = expect(await consume(variant, rejectedKeyForAction), 409, 'idempotency_mismatch')
    assert.deepEqual(Object.keys(refusal).sort(), ['code', 'message'])
    assert.deepEqual(expect(await consume(variant, rejectedKeyForAction), 409), refusal)
  }
  expect(await consume({ ...changed, authorId: author }, rejectedKeyForAction), 400)
  expect(await consume(changed, rejectedKeyForAction, otherOperator), 403)
  assert.deepEqual(await ledger(), { ...unspent, physical: '2', remaining: '0', facts: 1, movements: 1, audits: 1, receipts: 3 })
  const { rows: [posted] } = await owner.query(`
    SELECT e.original,e.original_hash,e.author_id,m.quantity::text,m.reservation_id,m.consumed_at,
      (SELECT count(*)::int FROM event_variants v WHERE v.event_id=e.event_id) AS variants
    FROM server_events e JOIN event_processing s ON s.event_id=e.event_id AND s.status='applied'
    JOIN physical_actions a ON a.event_id=e.event_id JOIN stock_movements m ON m.action_id=a.action_id AND m.org_id=a.org_id
    WHERE e.event_id=$1 AND m.id=$2 AND a.action_id=$3`, [applied.eventId, applied.movementId, body.physicalActionId])
  const { rows: history } = await owner.query(`
    SELECT original::jsonb AS variant FROM event_variants WHERE event_id=$1
      AND original::jsonb->>'requestId'=$2 ORDER BY original::jsonb#>>'{input,quantity}'`,
  [applied.eventId, rejectedKeyForAction])
  assert.deepEqual(history.map(row => row.variant), [changed, rejected].map(input => ({
    type: 'material_consumed', operationId: winner.operation, requestId: rejectedKeyForAction,
    authorId: receiver, deviceId: JSON.parse(posted.original).deviceId, input,
  })))
  assert.equal((await owner.query(`
    SELECT count(*)::int AS count FROM security_audit WHERE org_id=$1 AND actor_id=$2
      AND action='material_consumption_conflict' AND detail->>'eventId'=$3`,
  [org, receiver, applied.eventId])).rows[0].count, 3)
  assert.deepEqual(posted.original_hash, hashSecret(posted.original))
  assert.deepEqual([posted.author_id, posted.quantity, posted.reservation_id, posted.consumed_at.toISOString(), posted.variants],
    [receiver, '-8.0000', body.reservationId, body.occurredAt, 3])
  assert.deepEqual(JSON.parse(posted.original).payload, { ...body, operationId: winner.operation, orderId: winner.order,
    itemId: source.itemId, startAuthorizationId: authorization, movementId: applied.movementId })
  assert.deepEqual(applied, { ...JSON.parse(posted.original).payload, eventId: applied.eventId,
    authorId: receiver, receivedAt: applied.receivedAt, reservedRemaining: '0' })
  console.log('T02: receipt rollback, concurrent consumption 8/10 kg, other reserve 2 kg, replay and three distinct conflicts with verified authorship.')

  // The other reserve is unchanged, so checking only its version would accept a stale observation.
  const sharedPost = (input: typeof draw, key: string, physicalActionId: string, occurredAt: string) =>
    request('POST', sharedPath + '/consume', { ...operator, 'idempotency-key': key }, {
      ...input, expectedReservedRemaining: initial.source.reservedRemaining, physicalActionId, occurredAt,
      lotId: fixture.lot, positionId: fixture.position, handlingUnitId: source.handlingUnitId,
    })
  expect(await bases(sharedPath), 404, 'not_found')
  const beforeStale = await ledger()
  expect(await sharedPost(draw, randomUUID(), randomUUID(), new Date().toISOString()), 409, 'invalid_request')
  assert.deepEqual(await ledger(), beforeStale)
  const updated = { ...draw, remainingObserved: '0.750' }
  const checked = expect(await calculate(updated), 200)
  assert.deepEqual([checked.source.physicalQuantity, checked.source.reservedRemaining, checked.unexplained], ['2', '2', '0'])
  // The earlier debit of the same package belongs to another operation.
  await checkComponents(multiMaterial, [fixture.item, fixture.itemB])
  const sharedKey = randomUUID(), sharedAction = randomUUID(), occurredAt = new Date().toISOString()
  const submit = () => sharedPost(updated, sharedKey, sharedAction, occurredAt)
  const secondReceipt = expect(await submit(), 201)
  assert.deepEqual([secondReceipt.operationId, secondReceipt.reservationId, secondReceipt.quantity,
    secondReceipt.reservedRemaining, secondReceipt.authorId], [multiMaterial.operation, shared.id, '1.250', '0.75', receiver])
  assert.deepEqual(expect(await submit(), 201), secondReceipt)
  assert.deepEqual(expect(await consume(body, appliedKey), 201), applied)
  await checkComponents(multiMaterial, [fixture.itemB])
  assert.deepEqual(await ledger(), { ...beforeStale, physical: '0.75', other: '0.75', facts: 2, movements: 2,
    audits: 2, receipts: 4 })
  function confirmation(receipt: typeof applied, actualRemaining: string, remeasured = false) {
    return { consumptionEventId: receipt.eventId, versionId: receipt.versionId, handlingUnitId: receipt.handlingUnitId,
      unit: receipt.unit, actualRemaining, remeasured, occurredAt: new Date().toISOString() }
  }
  const recordRemaining = (path: string, input: object, key = randomUUID(), access = operator) =>
    request('POST', path + '/confirm-remaining', { ...access, 'idempotency-key': key }, input)
  const beforeConfirmation = await ledger()
  const stockBeforeReads = await effects()
  for (const access of [chief, readers.master, readers.foreignChief, otherOperator, readers.teammate]) {
    expect(await bases(inputsPath, access), 403, 'permission_denied')
  }
  expect(await request('GET', inputsPath, operator), 404)
  await owner.query("UPDATE production_orders SET status='returned',approved_version_id=NULL WHERE id=$1", [winner.order])
  try {
    expect(await bases(inputsPath), 409, 'version_stale')
  } finally {
    await owner.query("UPDATE production_orders SET status='approved',approved_version_id=$2 WHERE id=$1", [winner.order, winner.version])
  }
  await owner.query("UPDATE event_processing SET status='waiting_dependency',reason_code='dependency_missing' WHERE event_id=$1",
    [applied.eventId])
  try {
    expect(await bases(inputsPath), 404, 'not_found')
  } finally {
    await owner.query("UPDATE event_processing SET status='applied',reason_code=NULL WHERE event_id=$1", [applied.eventId])
  }
  await checkBases(inputsPath, applied, [applied.handlingUnitId])
  await checkBases(sharedPath, secondReceipt, [secondReceipt.handlingUnitId])
  assert.deepEqual(await effects(), stockBeforeReads)
  await checkReview(winner.operation, ['mixing_indicators', 'remaining_confirmations'])
  const matching = confirmation(applied, '2.000')
  const matchKey = randomUUID()
  expect(await recordRemaining(inputsPath, matching, matchKey, chief), 403)
  expect(await recordRemaining(inputsPath, matching, matchKey, otherOperator), 403)
  expect(await recordRemaining(inputsPath, { ...matching, consumptionEventId: secondReceipt.eventId }), 409, 'version_stale')
  expect(await recordRemaining(inputsPath, { ...matching, unit: 'g' }), 409, 'version_stale')
  // 0.75 is now on the shelf, but cannot confirm the first batch's 2 kg without a remeasurement.
  expect(await recordRemaining(inputsPath, confirmation(applied, '0.75')), 409, 'invalid_request')
  expect(await recordRemaining(inputsPath, { ...matching, remeasured: 'false' }), 400)
  expect(await recordRemaining(inputsPath, { ...matching, occurredAt: oneMicrosecondBefore(started.startedAt) }), 400)
  const matched = expect(await recordRemaining(inputsPath, matching, matchKey), 201)
  assert.deepEqual(matched, { ...matching, eventId: matched.eventId, operationId: winner.operation, authorId: receiver,
    startAuthorizationId: applied.startAuthorizationId, remainingObserved: '2.00', lossObserved: '0', receivedAt: matched.receivedAt })
  assert.deepEqual(expect(await recordRemaining(inputsPath, matching, matchKey), 201), matched)
  expect(await recordRemaining(inputsPath, { ...matching, actualRemaining: '3' }, matchKey), 409, 'idempotency_mismatch')
  await checkBases(inputsPath, applied, [])
  await checkReview(winner.operation, ['mixing_indicators'])
  await checkReview(multiMaterial.operation, [...absentReadings, 'remaining_confirmations'])
  await checkBases(sharedPath, secondReceipt, [secondReceipt.handlingUnitId])
  expect(await recordRemaining(sharedPath, confirmation(secondReceipt, '0.750000000000000001')), 409, 'invalid_request')
  const zero = confirmation(secondReceipt, '0.00', true)
  const zeroKey = randomUUID()
  const measured = expect(await recordRemaining(sharedPath, zero, zeroKey), 201)
  assert.deepEqual([measured.actualRemaining, measured.remainingObserved, measured.remeasured], ['0.00', '0.750', true])
  assert.deepEqual(expect(await recordRemaining(sharedPath, zero, zeroKey), 201), measured)
  await checkBases(sharedPath, secondReceipt, [])
  await checkReview(multiMaterial.operation, absentReadings)
  await owner.query("UPDATE event_processing SET status='waiting_dependency',reason_code='dependency_missing' WHERE event_id=$1",
    [measured.eventId])
  try {
    await checkBases(sharedPath, secondReceipt, [secondReceipt.handlingUnitId])
    await checkReview(multiMaterial.operation, [...absentReadings, 'remaining_confirmations'])
  } finally {
    await owner.query("UPDATE event_processing SET status='applied',reason_code=NULL WHERE event_id=$1", [measured.eventId])
  }
  assert.deepEqual(await ledger(), beforeConfirmation)
  const confirmations = await owner.query(`
    SELECT e.original::jsonb AS original,e.original_hash=sha256(convert_to(e.original,'UTF8')) AS intact
    FROM server_events e JOIN event_processing p USING(event_id)
    JOIN security_audit s ON s.org_id=e.org_id AND s.action=e.kind AND s.actor_id=e.author_id
      AND s.detail->>'eventId'=e.event_id::text
    WHERE e.org_id=$1 AND e.kind='remaining_confirmed' AND p.status='applied'`, [org])
  assert.equal(confirmations.rowCount, 2)
  for (const [receipt, input] of [[matched, matching], [measured, zero]]) {
    const { original, intact } = confirmations.rows.find(row => row.original.eventId === receipt.eventId)
    assert.deepEqual([intact, original.authorId, original.operationId, original.payload], [true, receiver, receipt.operationId, input])
  }
  const conflicts = await owner.query('SELECT original FROM event_variants WHERE event_id=$1', [matched.eventId])
  assert.equal(conflicts.rowCount, 1)
  assert.deepEqual(JSON.parse(conflicts.rows[0].original).payload, { ...matching, actualRemaining: '3' })
  const { rows: [preserved] } = await owner.query('SELECT original,original_hash FROM server_events WHERE event_id=$1', [applied.eventId])
  assert.deepEqual(preserved, { original: posted.original, original_hash: posted.original_hash })
  console.log('T02 shared package: stale preview refused, 8 + 1.250 kg consumed once, 0.75 kg still reserved.')

  // The other package is now empty. Recover both sources even when the live reserve omits it.
  const emptyLine = expect(await request('GET', sharedPath, operator), 200).sources
    .find((row: { positionId: string }) => row.positionId === firstB)
  const emptied = expect(await request('POST', sharedPath + '/consume', { ...operator, 'idempotency-key': randomUUID() }, {
    versionId: multiMaterial.version, reservationId: emptyLine.reservationId, positionId: firstB,
    handlingUnitId: emptyLine.handlingUnitId, lotId: fixture.lotB, unit: 'kg', quantity: '1', lossObserved: '0',
    remainingObserved: '0.00', physicalActionId: randomUUID(), occurredAt: new Date().toISOString(),
  }), 201)
  assert.deepEqual([emptied.remainingObserved, emptied.reservedRemaining], ['0.00', '0'])
  await checkBases(sharedPath, secondReceipt, [emptied.handlingUnitId], emptied)
  await checkBases(inputsPath, applied, [])
  const emptyCheck = confirmation(emptied, '0')
  expect(await recordRemaining(sharedPath, { ...emptyCheck,
    consumptionEventId: emptied.eventId.toUpperCase(), handlingUnitId: emptied.handlingUnitId.toUpperCase() }), 201)
  await checkBases(sharedPath, secondReceipt, [], emptied)

  // C0 event protocol § success: 10 physical, 4 reserved, 3 used, 6 still available.
  const position = await inboundPosition(fixture.lotB, 'T02-partial', 10)
  const startKey = randomUUID()
  const grant = expect(await send(partial, startKey), 200)
  expect(await confirm(partial, startKey, grant), 200)
  const path = '/operations/' + partial.operation + '/mixing-inputs'
  const [line] = expect(await request('GET', path, operator), 200).sources
  assert.deepEqual([line.positionId, line.reservedRemaining, line.unit], [position, '4', 'kg'])
  const post = (input: object, key = randomUUID()) =>
    request('POST', path + '/consume', { ...operator, 'idempotency-key': key }, input)
  async function checkBalance(physical: string, reserved: string) {
    const rows = expect(await request('GET', '/inventory?locationId=' + fixture.location, chief), 200)
    const row = rows.find((entry: { positionId: string }) => entry.positionId === position)
    assert.deepEqual([row.lotId, row.handlingUnitId, row.physicalQuantity, row.reservedQuantity,
      row.availableQuantity.replace(/[.]0+$/, '')], [line.lotId, line.handlingUnitId, physical, reserved, '6'])
  }
  await checkBalance('10', '4')
  const part = { versionId: partial.version, reservationId: line.reservationId, positionId: position,
    handlingUnitId: line.handlingUnitId, lotId: line.lotId, unit: line.unit, expectedReservedRemaining: '4.000',
    physicalActionId: randomUUID(), quantity: '3.000', remainingObserved: '7.00', lossObserved: '0',
    occurredAt: new Date().toISOString() }
  const partKey = randomUUID()
  expect(await post({ ...part, expectedReservedRemaining: '3.99' }, partKey), 409, 'version_stale')
  expect(await post({ ...part, unit: 'g' }), 409, 'version_stale')
  expect(await post({ ...part, lossObserved: '0.01', remainingObserved: '6.99' }), 409)
  await checkBalance('10', '4')
  const [one, duplicate] = await Promise.all([post(part, partKey), post(part, partKey)])
  const firstPart = expect(one, 201)
  assert.deepEqual(expect(duplicate, 201), firstPart)
  assert.deepEqual([firstPart.quantity, firstPart.reservedRemaining, firstPart.authorId], ['3.000', '1', receiver])
  await checkBases(path, firstPart, [firstPart.handlingUnitId])
  expect(await recordRemaining(path, confirmation(firstPart, '7')), 201)
  await checkBases(path, firstPart, [])
  await checkReview(partial.operation, absentReadings)
  await checkBalance('7', '1')
  const next = { ...part, expectedReservedRemaining: '1', quantity: '0.125000000000000001',
    remainingObserved: '6.874999999999999999', occurredAt: new Date().toISOString(), physicalActionId: randomUUID() }
  expect(await post({ ...next, quantity: '1.000000000000000001', remainingObserved: '5.999999999999999999' }), 409)
  expect(await post({ ...next, expectedReservedRemaining: '4' }), 409, 'version_stale')
  await checkBalance('7', '1')
  const race = await Promise.all([post(next), post({ ...next, physicalActionId: randomUUID() })])
  assert.deepEqual(race.map(r => r.statusCode).sort(), [201, 409])
  const remainder = '0.874999999999999999'
  assert.equal(expect(race.find(r => r.statusCode === 201)!, 201).reservedRemaining, remainder)
  await checkBalance(next.remainingObserved, remainder)
  const last = { ...next, expectedReservedRemaining: undefined, physicalActionId: randomUUID(),
    occurredAt: new Date().toISOString(), quantity: remainder, remainingObserved: '6' }
  const finalDraw = expect(await post(last), 201)
  assert.equal(finalDraw.reservedRemaining, '0')
  assert.deepEqual(expect(await post(part, partKey), 201), firstPart)
  assert.deepEqual(expect(await post(part), 201), firstPart)
  expect(await post({ ...part, expectedReservedRemaining: '1' }, partKey), 409, 'idempotency_mismatch')
  expect(await recordRemaining(path, confirmation(firstPart, '7')), 409, 'version_stale')
  await checkBases(path, finalDraw, [finalDraw.handlingUnitId])
  await checkReview(partial.operation, [...absentReadings, 'remaining_confirmations'])
  // Simulate equal registration times on the isolated fixture, preserving both originals.
  const originalTime = (await owner.query('SELECT received_at::text AS stamp FROM server_events WHERE event_id=$1',
    [firstPart.eventId])).rows[0].stamp
  await owner.query('UPDATE server_events SET received_at=(SELECT received_at FROM server_events WHERE event_id=$1) WHERE event_id=$2',
    [finalDraw.eventId, firstPart.eventId])
  try {
    expect(await bases(path), 409, 'version_stale')
    await checkReview(partial.operation, [...absentReadings, 'ambiguous_consumption'])
    expect(await recordRemaining(path, confirmation(finalDraw, '6')), 409, 'version_stale')
  } finally {
    await owner.query('UPDATE server_events SET received_at=$1 WHERE event_id=$2', [originalTime, firstPart.eventId])
  }
  await checkBases(path, finalDraw, [finalDraw.handlingUnitId])
  await checkBalance('6', '0')
  console.log('§9.3 remaining basis: scoped packages, zero reserve, exact zero, latest receipt, ties and read-only stock.')
  const { rows: [parts] } = await owner.query(`
    SELECT count(DISTINCT e.event_id)::int AS facts,count(m.id)::int AS movements,
      trim_scale(sum(m.quantity))::text AS delta FROM stock_movements m
    JOIN physical_actions a USING (org_id,action_id)
    JOIN server_events e USING (org_id,event_id)
    WHERE m.reservation_id=$1 AND m.position_id=$2 AND m.kind='consumption' AND e.author_id=$3`,
  [line.reservationId, position, receiver])
  assert.deepEqual(parts, { facts: 3, movements: 3, delta: '-4' })
  console.log('T02: 10/4/6 -> 7/1/6 kg, exact partial race, whole remainder, historical receipt, three movements totalling -4 kg.')

  await verifyPreparationLoss()
  await verifyComponentReview()
  await verifyReceivedStock()
  await checkReuse()

  async function checkReuse() {
    const { root, stage, headers, choices, submit, prepare, consumeOutput } =
      await reuseOrders(request, chief, readers, fixture.suspension, workshop, receiver, operator, effects)
    assert.deepEqual(await choices(), [])
    const raw = await receiveRaw(fixture.lossItem, fixture.location)
    const produced = await checkClose(pendingBatch, true, raw, async id => {
      assert.deepEqual(await choices(), [])
      expect(await (await submit(id)).approve(), 409)
    })
    const { scan, damage, rejectInvalid, verifyDamage } = outputDamageCommands(request, operator, receiver, operatorDevice, signDamage)
    const target = expect(await scan(pendingBatch.operation), 200)
    assert.deepEqual(expect(await scan(pendingBatch.operation, readers.master), 200), target)
    for (const who of [otherOperator, readers.outsideMaster]) expect(await scan(pendingBatch.operation, who), 404)
    for (const who of [chief, readers.localQa, readers.foreignQa]) expect(await scan(pendingBatch.operation, who), 403)
    await rejectInvalid(target)
    const selected = produced.positionId
    assert.deepEqual(await choices(), [selected])
    const spare = (await checkClose(freeBatch, false)).positionId
    const rejected = await checkClose(failedBatch, true)
    const negative = rejected.positionId
    for (const batch of [freeBatch, failedBatch]) expect(await scan(batch.operation), 404)
    const broken = await checkClose(damagedBatch, true)
    const full = expect(await scan(damagedBatch.operation), 200)
    const follow = await prepare(broken.positionId)
    const beforeDamage = await effects()
    assert.equal(full.positionId, broken.positionId)
    await verifyDamage(full, chief, workshop, verifyQuality)
    expect(await send(follow, randomUUID(), undefined, operator, follow.version, '1'), 409, 'quality_restricted')
    const afterDamage = await effects()
    for (const field of ['positions', 'movements', 'reserves'] as const) assert.deepEqual(afterDamage[field], beforeDamage[field])
    const isolated = (await checkClose(isolatedBatch, true)).positionId
    assert.deepEqual(await choices(), [selected, spare].sort())
    for (const id of [fixture.position, negative, isolated]) expect(await (await submit(id)).approve(), 409)
    const stale = await submit(selected)
    const one = await prepare(selected)
    const two = await prepare(selected)
    assert.deepEqual(await choices(), [selected, spare].sort())
    expect(await request('POST', root + '/' + one.order + '/material-request', headers(readers.master),
      { baseVersionId: one.version }), 409, 'no_material_shortfall')
    const keys = [randomUUID(), randomUUID()]
    const attempts = await Promise.all([one, two].map((target, i) => send(target, keys[i], undefined, operator, target.version, '1')))
    assert.deepEqual(attempts.map(row => row.statusCode).sort(), [200, 409], attempts.map(row => row.body).join())
    expect(attempts.find(row => row.statusCode === 409)!, 409, 'insufficient_quantity')
    const winner = attempts.findIndex(row => row.statusCode === 200)
    expect(await damage(target), 409)
    const batch = [one, two][winner]
    const start = expect(await confirm(batch, keys[winner], expect(attempts[winner], 200)), 200)
    const loser = [two, one][winner]
    const path = root + '/' + loser.order
    const balance = expect(await request('GET', path + '/raw-material-shortfall', chief), 200)
    assert.equal(balance.materials[0].shortfallQuantity, '1000')
    expect(await request('POST', path + '/material-request', headers(readers.master), { baseVersionId: loser.version }), 409, 'invalid_request')
    expect(await stale.approve(), 409)
    expect(await request('POST', stale.path + '/decision', headers(),
      { baseVersionId: stale.baseVersionId, action: 'force_approve', reason: stage }), 409)
    assert.deepEqual(await choices(), [spare])
    const { rows } = await owner.query(`SELECT p.id,p.physical_quantity::text,r.remaining::text,
      (SELECT count(*)::int FROM stock_movements m WHERE m.position_id=p.id) AS movements
      FROM stock_positions p LEFT JOIN reservations r ON r.position_id=p.id WHERE p.id=$1`, [selected])
    assert.deepEqual(rows, [{ id: selected, physical_quantity: '1000', remaining: '1000', movements: 1 }])
    const beforeDraw = await effects()
    const route = '/operations/' + batch.operation
    const inputs = route + '/mixing-inputs'
    const deliver = operatorDelivery(owner, org, request, operator, receiver, operatorDevice, batch.operation, start.startAuthorizationId)
    const debit = await consumeOutput(batch, produced, start.startedAt, deliver, [readers.teammate], { positionId: spare })
    expect(await send(loser, randomUUID(), undefined, operator, loser.version, '1'), 409, 'insufficient_quantity')
    assert.deepEqual(await choices(), [spare])
    await checkBases(inputs, debit, [produced.handlingUnitId])
    await recordReviewReadings(batch, start)
    const confirmed = await deliver(inputs + '/confirm-remaining', confirmation(debit, '0'))
    assert.equal(confirmed.receipt.remainingObserved, '0')
    await checkBases(inputs, debit, [])
    await checkReview(batch.operation, [])
    const journal = expect(await read(operator, batch.operation), 200)
    const submission = await deliver(route + '/mixing-submissions', { versionId: batch.version,
      startAuthorizationId: start.startAuthorizationId, snapshot: journal.snapshot })
    assert.deepEqual(submission.original.latestDrawIds, [debit.eventId])
    assert.equal(submission.original.readings.length, 5)
    const review = expect(await request('GET', route + '/close-review', readers.master), 200)
    assert.deepEqual([review.submissionEventId, review.quantity, review.unit, review.qcRequired],
      [submission.receipt.eventId, '1000', 'g', false])
    const decision = { versionId: batch.version, decision: 'close', submissionEventId: submission.receipt.eventId,
      locationId: fixture.location, packageCode: batch.operation, packageKind: 'Бак', lotNumber: batch.version }
    const master = headers(readers.master)
    const close = () => request('POST', route + '/close', master, decision)
    const output = expect(await close(), 201)
    assert.deepEqual(expect(await close(), 201), output)
    assert.notEqual(output.handlingUnitId, produced.handlingUnitId)
    assert.notEqual(output.outputLotId, produced.outputLotId)
    assert.deepEqual(await choices(), [output.positionId, spare].sort())
    await verifyProductionChain(owner, org, raw, produced, debit, output, beforeDraw, await effects())
    const blocked = await submit(spare)
    await owner.query("INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,'isolation')", [org, spare])
    expect(await blocked.approve(), 409)
    assert.deepEqual(await choices(), [output.positionId])
    console.log('Subsequent PZ: exact output reserved once, stale approval denied, spare never substituted.')
    await verifyRechecks(owner, request, readers, operator, chief, choices, output.positionId, negative, effects,
      change => verifyQuality(negative, 'production_negative', null, change))
    for (const actor of [operator, readers.master]) {
      const row = expect(await scan(failedBatch.operation, actor), 200)
      assert.deepEqual([row.positionId, row.packageCode, row.lotId, row.handlingUnitId],
        [negative, failedBatch.operation, rejected.outputLotId, rejected.handlingUnitId])
    }
    const orders = [await prepare(negative), await prepare(negative)]
    const reserve = (index: number, key = randomUUID()) =>
      send(orders[index], key, undefined, operator, orders[index].version, '1')
    const unchanged = await effects()
    await withRestrictions(owner, negative, async () => {
      assert.deepEqual(await choices(), [output.positionId])
      expect(await scan(failedBatch.operation), 404)
      expect(await reserve(0), 409)
      assert.deepEqual(await effects(), unchanged)
    })
    const requests = [randomUUID(), randomUUID()]
    const race = await Promise.all(requests.map((key, i) => reserve(i, key)))
    assert.deepEqual(race.map(r => r.statusCode).sort(), [200, 409])
    const index = race.findIndex(r => r.statusCode === 200)
    const receipt = expect(race[index], 200)
    const reserved = await effects()
    const replay = expect(await reserve(index, requests[index]), 200)
    assert.equal(replay.replayed, true)
    assert.deepEqual(replay.reservationIds, receipt.reservationIds)
    assert.equal(replay.startAuthorizationId, receipt.startAuthorizationId)
    assert.deepEqual(await effects(), reserved)
    assert.deepEqual(reserved.movements, unchanged.movements)
    assert.deepEqual(reserved.positions, unchanged.positions)
    assert.equal(reserved.reserves.length, unchanged.reserves.length + 1)
    assert.equal(reserved.authorizations.length, unchanged.authorizations.length + 1)
    const lines = await owner.query(`SELECT r.id,r.position_id,p.lot_id,p.handling_unit_id,r.remaining::text
      FROM reservations r JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
      WHERE r.org_id=$1 AND r.authorization_id=$2`, [org, receipt.startAuthorizationId])
    assert.deepEqual(lines.rows, [{ id: receipt.reservationIds[0], position_id: negative,
      lot_id: rejected.outputLotId, handling_unit_id: rejected.handlingUnitId, remaining: '1000' }])
    assert.deepEqual(await choices(), [output.positionId])

    const next = orders[index]
    const cachedKey = requests[index]
    // A cached approval from the other issued order cannot renew or confirm this start.
    expect(await send(next, randomUUID(), receipt.startAuthorizationId, operator, orders[1 - index].version, '1'), 409, 'version_stale')
    expect(await confirm(next, keys[winner], expect(attempts[winner], 200)), 409, 'version_stale')
    assert.deepEqual(await effects(), reserved)
    const deniedActors = [otherOperator, readers.master, readers.foreignOperator]
    for (const actor of deniedActors) {
      expect(await send(next, randomUUID(), receipt.startAuthorizationId, actor, next.version, '1'), 403)
      expect(await confirm(next, cachedKey, receipt, randomUUID(), false, actor), 403)
    }
    await withRestrictions(owner, negative, async () => {
      expect(await confirm(next, cachedKey, receipt), 409, 'quality_restricted')
      assert.deepEqual(await effects(), reserved)
    })
    const freshKey = randomUUID()
    const grant = expect(await send(next, freshKey, receipt.startAuthorizationId, operator, next.version, '1'), 200)
    assert.deepEqual(grant.reservationIds, receipt.reservationIds)
    assert.equal(grant.startAuthorizationId, receipt.startAuthorizationId)
    const starts = await Promise.all([confirm(next, freshKey, grant), confirm(next, freshKey, grant)])
    assert.deepEqual(starts.map(r => r.statusCode).sort(), [200, 409])
    const started = expect(starts.find(r => r.statusCode === 200)!, 200)
    const ready = await effects()
    for (const field of ['positions', 'reserves', 'movements']) assert.deepEqual(ready[field], reserved[field])
    const post = operatorDelivery(owner, org, request, operator, receiver, operatorDevice, next.operation, grant.startAuthorizationId)
    const consumed = await consumeOutput(next, rejected, started.startedAt, post, deniedActors, { handlingUnitId: output.handlingUnitId })
    assert.equal(consumed.reservationId, receipt.reservationIds[0])
    const spent = await effects()
    expect(await reserve(1 - index), 409)
    assert.deepEqual(await effects(), spent)
    console.log('Rechecked output: fresh start, exact 1000 g consumed once, replay, no substitution')
  }

  async function checkClose(batch: typeof first, qcRequired: boolean, raw?: RawReceipt, pending?: (id: string) => Promise<void>) {
    const rawPosition = raw?.payload.positionId ?? await inboundPosition(fixture.lossLot, 'RAW-' + batch.operation, 8)
    const key = randomUUID()
    const start = expect(await confirm(batch, key, expect(await send(batch, key), 200)), 200)
    const root = '/operations/' + batch.operation
    const post = (suffix: string, input: object, access = operator, id = randomUUID()) =>
      request('POST', root + suffix, { ...access, 'idempotency-key': id }, input)
    const path = '/mixing-inputs'
    const [source] = expect(await request('GET', root + path, operator), 200).sources
    assert.equal(source.positionId, rawPosition)
    if (raw) assert.equal(source.handlingUnitId, raw.payload.packaging[0].handlingUnitId)
    const draw = { versionId: batch.version, reservationId: source.reservationId, positionId: source.positionId,
      handlingUnitId: source.handlingUnitId, lotId: raw?.payload.lotId ?? fixture.lossLot, physicalActionId: randomUUID().toUpperCase(), unit: 'kg',
      quantity: '8', remainingObserved: '0', lossObserved: '0', occurredAt: start.startedAt }
    const debit = expect(await post(path + '/consume', draw), 201)
    const [reading, density] = await recordReviewReadings(batch, start)
    const verifyDensity = batch === pendingBatch && await correctDensity(owner, request, operator, root, density)
    const access = qcRequired ? readers.master : chief
    const decision = { versionId: batch.version, decision: 'close', submissionEventId: randomUUID(),
      locationId: fixture.location, packageCode: batch.operation, packageKind: 'Бак', lotNumber: batch.version }
    const close = (id = randomUUID(), change = {}, who = access) => post('/close', { ...decision, ...change }, who, id)
    expect(await close(), 409)
    expect(await recordRemaining(root + path, confirmation(debit, '0')), 201)
    async function submit() {
      const journal = expect(await read(operator, batch.operation), 200)
      const receipt = expect(await post('/mixing-submissions', { versionId: batch.version,
        startAuthorizationId: start.startAuthorizationId, snapshot: journal.snapshot }), 201)
      decision.submissionEventId = receipt.eventId
    }
    await submit()
    const review = (who = access) => request('GET', root + '/close-review', who)
    expect(await review(operator), 403)
    expect(await review(readers.outsideMaster), 404)
    expect(await review(readers.foreignChief), 404)
    const preview = expect(await review(), 200)
    assert.deepEqual([preview.closed, preview.versionId, preview.submissionEventId, preview.qcRequired, preview.quantity],
      [false, batch.version, decision.submissionEventId, qcRequired, '1000'])
    assert.ok(preview.locations.some((l: { id: string }) => l.id === fixture.location))
    expect(await close(randomUUID(), {}, operator), 403)
    for (const who of [readers.foreignChief, readers.outsideMaster]) expect(await close(randomUUID(), {}, who), 404)
    expect(await close(randomUUID(), { versionId: randomUUID() }), 409)
    expect(await close(randomUUID(), { locationId: randomUUID() }), 409)
    const originals = async () => (await owner.query(`SELECT original,original_hash FROM server_events
      WHERE org_id=$1 AND kind IN ('operation_result','operation_closed')
      AND original::jsonb#>>'{payload,operationId}'=$2 ORDER BY kind`, [org, batch.operation])).rows
    const plan = (await owner.query('SELECT snapshot FROM production_order_versions WHERE id=$1', [batch.version])).rows[0].snapshot
    const replace = (value: object) => owner.query('UPDATE production_order_versions SET snapshot=$2 WHERE id=$1', [batch.version, value])
    const variants = [{ toleranceText: 'По методике' }, { qcRequired: undefined }, { mixType: 'Б' }].map(change => {
      const altered = structuredClone(plan)
      Object.assign(altered.plan.requirements.mixOutputs[0], change)
      return altered
    })
    for (const preparationRequired of [true, undefined]) {
      const altered = structuredClone(plan)
      altered.plan.requirements.materials[0].preparationRequired = preparationRequired
      variants.push(altered)
    }
    const multiple = structuredClone(plan)
    multiple.plan.requirements.mixOutputs.push({ ...multiple.plan.requirements.mixOutputs[0], mixType: 'Б' })
    multiple.plan.route.batches.push({ ...multiple.plan.route.batches[0], mixType: 'Б' })
    for (const altered of [...variants, multiple]) {
      await replace(altered)
      try {
        expect(await review(), 409, 'invalid_request')
        expect(await close(), 409, 'invalid_request')
      } finally { await replace(plan) }
    }
    const before = await effects()
    expect(await close(randomUUID(), { packageCode: 'T03-10' }), 409)
    assert.deepEqual(await originals(), [])
    assert.deepEqual(await effects(), before)
    const edit = () => post('/measurements', { ...reading, measurementId: randomUUID() })
    expect(await edit(), 201)
    expect(await review(), 409, 'version_stale')
    expect(await close(), 409, 'version_stale')
    await submit()
    const ids = [randomUUID(), randomUUID()]
    const revise = () => post('/measurements/corrections', { measurementId: reading.measurementId, occurredAt: new Date().toISOString(),
      oldValue: reading.value, newValue: '1.02', reason: 'Исправлена вязкость' })
    const race = await Promise.all([close(ids[0]), close(ids[1]), verifyDensity ? revise() : edit()])
    if (race[2].statusCode === 201) {
      expect(race[0], 409)
      expect(race[1], 409)
      expect(await close(), 409)
      await submit()
      race.splice(0, 2, ...await Promise.all(ids.map(id => close(id))))
    } else expect(race[2], 409)
    const won = race[0].statusCode === 201 ? 0 : 1
    const receipt = expect(race[won], 201)
    expect(race[1 - won], 409)
    assert.deepEqual(expect(await review(), 200), { closed: true, operationId: batch.operation, authorId: receipt.authorId })
    assert.deepEqual(expect(await close(ids[won]), 201), receipt)
    expect(await close(ids[won], { packageCode: 'changed' }), 409, 'idempotency_mismatch')
    expect(await close(), 409)
    expect(await edit(), 409)
    assert.equal(expect(await read(access, batch.operation), 200).operationStatus, 'Операция закрыта')
    const after = await effects()
    assert.deepEqual(after.reserves, before.reserves)
    assert.equal(after.movements.length, before.movements.length + 1)
    assert.equal(after.positions.length, before.positions.length + 1)
    const events = await originals()
    assert.equal(events.length, 2)
    for (const row of events) {
      assert.deepEqual(row.original_hash, hashSecret(row.original))
      assert.equal(JSON.parse(row.original).versionId, batch.version)
    }
    const result = JSON.parse(events[1].original).payload
    assert.deepEqual(result.consumptionActionIds, [draw.physicalActionId.toLowerCase()])
    assert.deepEqual(result.parameters.inputs, [{ lotId: draw.lotId, eventId: debit.eventId, actionId: debit.physicalActionId.toLowerCase() }])
    const inventory = async () => expect(await request('GET', '/inventory?lotId=' + receipt.outputLotId, chief), 200)
    const [position] = await inventory()
    assert.deepEqual([position.positionId, position.physicalQuantity, position.availableQuantity, position.qualityState],
      [receipt.positionId, '1000', qcRequired ? '0' : '1000', qcRequired ? 'unknown' : 'eligible'])
    const negative = batch === failedBatch
    const input: { densityApprovalId?: string } & Record<string, string> = { resultEventId: receipt.resultEventId.toUpperCase(), closeEventId: receipt.eventId.toUpperCase(), versionId: batch.version,
      outputLotId: receipt.outputLotId, handlingUnitId: receipt.handlingUnitId,
      conclusion: negative ? 'negative' : 'positive', reason: negative ? 'Плотность ниже минимума' : 'Критерии выполнены' }
    const decide = (id = randomUUID(), change = {}, who = readers.localQa) =>
      post('/production-quality', { ...input, ...change }, who, id)
    const queue = async (who = readers.localQa) => expect(await request('GET', '/production-quality', who), 200).outputs
    if (!qcRequired) {
      assert.deepEqual(await queue(), [])
      expect(await decide(), 409)
      return receipt
    }
    await pending?.(receipt.positionId)
    assert.equal(position.qualityReason, 'production_pending')
    for (const who of [operator, chief, readers.master]) expect(await request('GET', '/production-quality', who), 403)
    for (const who of [readers.qa, readers.foreignQa]) assert.deepEqual(await queue(who), [])
    const [reviewed] = await queue()
    assert.equal(reviewed.source.resultEventId, receipt.resultEventId)
    assert.equal(reviewed.checks[0].passed, !negative)
    assert.deepEqual(reviewed.checks[0].criterion, plan.plan.requirements.criteria[0])
    for (const who of [operator, chief, readers.master]) expect(await decide(randomUUID(), {}, who), 403)
    for (const who of [readers.qa, readers.foreignQa]) expect(await decide(randomUUID(), {}, who), 404)
    for (const field of ['versionId', 'resultEventId', 'closeEventId', 'outputLotId', 'handlingUnitId']) {
      expect(await decide(randomUUID(), { [field]: randomUUID() }), 409)
    }
    expect(await decide(randomUUID(), { quantity: '500' }), 400)
    expect(await decide(randomUUID(), { conclusion: 'negative', reason: ' ' }), 400)
    if (negative) expect(await decide(randomUUID(), { conclusion: 'positive' }), 409, 'invalid_request')
    const decisions = async () => (await owner.query(`SELECT original,original_hash,author_id,device_id FROM server_events
      WHERE org_id=$1 AND kind='production_quality_decided' AND (original::jsonb->>'resultEventId')::uuid=$2`,
    [org, receipt.resultEventId])).rows
    const retryKey = randomUUID()
    if (verifyDensity) {
      expect(await revise(), 409, 'version_stale')
      await verifyDensity(reviewed.checks[0], [chief, readers.master, readers.localQa, readers.foreignQa], async () => {
        expect(await read(access, batch.operation), 409, 'version_stale')
        expect(await decide(), 409, 'version_stale')
        assert.deepEqual(await queue(), [])
        const stock = await inventory()
        assert.deepEqual(stock, [{ ...position, asOf: stock[0].asOf }])
      })
      for (const change of [{ method: 'Другой метод' }, { mixingIndicator: undefined }, { comparison: 'unknown' }]) {
        const altered = structuredClone(plan)
        Object.assign(altered.plan.requirements.criteria[0], change)
        await replace(altered)
        try { assert.deepEqual(await queue(), []); expect(await decide(), 409) } finally { await replace(plan) }
      }
      await owner.query("ALTER TABLE security_audit ADD CONSTRAINT fail_qc CHECK(action <> 'production_quality_decided') NOT VALID")
      try { expect(await decide(retryKey), 503) } finally { await owner.query('ALTER TABLE security_audit DROP CONSTRAINT fail_qc') }
    }
    assert.deepEqual(await decisions(), [])
    assert.equal((await inventory())[0].availableQuantity, '0')
    if (verifyDensity || negative) input.densityApprovalId = await checkClosedDensity(owner, request, root, operator, otherOperator, chief,
      readers, reviewed, negative, decide, queue, inventory)
    if (batch === isolatedBatch) {
      await owner.query("INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,'isolation')", [org, receipt.positionId])
    }
    if (negative && process.env.C218_TEST_TLS_DIR) {
      await verifyQuality(receipt.positionId, 'production_pending', 'production_negative', async () => {
        await assert.rejects(request('POST', root + '/production-quality',
          { ...readers.localQa, 'idempotency-key': retryKey }, input, true), /Receipt lost after commit/)
      })
      assert.equal((await decisions()).length, 1)
    }
    const keys = [retryKey, batch === isolatedBatch ? randomUUID() : retryKey]
    const results = await Promise.all(keys.map(id => decide(id)))
    const winner = results[0].statusCode === 201 ? 0 : 1
    const accepted = expect(results[winner], 201)
    if (keys[0] === keys[1]) assert.deepEqual(expect(results[1-winner], 201), accepted)
    else expect(results[1-winner], 409)
    assert.deepEqual(expect(await decide(keys[winner]), 201), accepted)
    expect(await decide(keys[winner], { reason: 'Замена' }), 409, 'idempotency_mismatch')
    expect(await decide(randomUUID(), { conclusion: negative ? 'positive' : 'negative', reason: 'Замена' }), 409)
    assert.equal(accepted.requestId, keys[winner])
    assert.deepEqual(await queue(), [])
    const rows = await decisions()
    assert.equal(rows.length, 1)
    const [event] = rows
    const original = JSON.parse(event.original)
    assert.deepEqual(event.original_hash, hashSecret(event.original))
    assert.deepEqual([event.author_id, event.device_id, original.eventId, original.quantity, original.unit, original.reason],
      [localQa.author, localQa.device, accepted.eventId, '1000', 'g', input.reason])
    assert.equal(original.resultEventId, input.resultEventId)
    assert.equal(original.closeEventId, input.closeEventId)
    assert.equal(original.checks[0].passed, !negative)
    assert.deepEqual(original.checks[0].criterion, plan.plan.requirements.criteria[0])
    expect(await revise(), 409, 'version_stale')
    assert.deepEqual(await originals(), events)
    assert.deepEqual(await effects(), after)
    const [updated] = await inventory()
    assert.deepEqual([updated.physicalQuantity, updated.availableQuantity, updated.qualityReason],
      ['1000', batch === pendingBatch || batch === damagedBatch ? '1000' : '0', negative ? 'production_negative' : batch === isolatedBatch ? 'isolation' : null])
    console.log('Production QC, full output:', accepted.conclusion, updated.availableQuantity, updated.qualityReason)
    return receipt
  }


  async function verifyReceivedStock() {
    // PICK-DELAYED supplies 4 g. PICK-12 is physically present but isolated. PICK-4 is still in transit.
    const before = await effects()
    expect(await send(fromWarehouse), 409, 'insufficient_quantity')
    assert.deepEqual(await effects(), before)

    const eventId = await delivery.receive()
    const received = await effects()
    assert.equal(received.movements.length, before.movements.length + 1)
    assert.deepEqual(received.reserves, before.reserves)
    const key = randomUUID()
    const allowed = expect(await send(fromWarehouse, key), 200)
    assert.equal(allowed.replayed, false)
    const reserved = await effects()
    assert.deepEqual(reserved.positions, received.positions)
    assert.deepEqual(reserved.movements, received.movements)
    assert.equal(reserved.reserves.length, received.reserves.length + 2)
    assert.equal(reserved.authorizations.length, received.authorizations.length + 1)
    const { rows } = await owner.query(`
      SELECT r.id, r.position_id, p.handling_unit_id, w.transfer_id, w.action_id
      FROM start_authorizations a
      JOIN reservations r ON (r.org_id,r.authorization_id)=(a.org_id,a.id)
      JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
      JOIN warehouse_transfer_receipts w ON (w.org_id,w.position_id)=(p.org_id,p.id)
      WHERE (a.org_id,a.id,a.operation_id,a.order_version_id,a.employee_id)=($1,$2,$3,$4,$5)
        AND a.used_at IS NULL AND p.lot_id=$6 AND p.physical_quantity=4 AND r.quantity=4 AND r.remaining=4`,
    [org, allowed.startAuthorizationId, fromWarehouse.operation, fromWarehouse.version, receiver, delivery.lotId])
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map(row => row.id).sort(), [...allowed.reservationIds].sort())
    assert.deepEqual(rows.map(row => row.handling_unit_id).sort(), [delivery.existingUnit, delivery.incomingUnit].sort())
    const incoming = rows.find(row => row.handling_unit_id === delivery.incomingUnit)
    assert.equal(incoming.transfer_id, delivery.transferId)
    assert.equal(incoming.action_id, eventId)
    const { confirmationToken: _, ...original } = allowed
    assert.deepEqual(expect(await send(fromWarehouse, key), 200), { ...original, replayed: true })
    assert.deepEqual(await effects(), reserved)
    console.log('T03 receipt: insufficient before PICK-4, then 4 + 4 g reserved once, isolated 12.5 g excluded, no draw.')

    const confirmKey = randomUUID()
    const started = expect(await confirm(fromWarehouse, key, allowed, confirmKey), 200)
    const { operation: operationId, version: versionId, order: orderId } = fromWarehouse
    const fact = { operationId, versionId, startAuthorizationId: allowed.startAuthorizationId, startedAt: started.startedAt }
    assert.deepEqual(started, { ...fact, replayed: false })
    assert.deepEqual(expect(await confirm(fromWarehouse, key, allowed, confirmKey, true), 200), { ...fact, replayed: true })
    const { rows: starts } = await owner.query(`
      SELECT s.actor_id, s.detail FROM start_authorizations a
      JOIN current_operation_assignments c ON (c.org_id,c.operation_id,c.revision,c.employee_id)
        =(a.org_id,a.operation_id,a.assignment_revision,a.employee_id)
      JOIN security_audit s ON s.org_id=a.org_id AND s.action='critical_start_confirmed'
        AND s.detail->>'operationId'=a.operation_id::text
      WHERE (a.org_id,a.order_id,a.operation_id,a.order_version_id,a.employee_id,a.id)=($1,$2,$3,$4,$5,$6)
        AND a.used_at=$7::timestamptz`, [org, orderId, operationId, versionId, receiver, fact.startAuthorizationId, fact.startedAt])
    assert.deepEqual(starts, [{ actor_id: receiver, detail: fact }])

    const { sources, ...context } = expect(await request('GET', '/operations/' + operationId + '/mixing-inputs', operator), 200)
    assert.deepEqual(context, { operationId, versionId, orderId })
    assert.equal(sources.length, 2)
    for (const row of rows) {
      const input = sources.find((s: { reservationId: string }) => s.reservationId === row.id)
      assert.ok(input)
      assert.deepEqual([input.positionId, input.handlingUnitId, input.lotId, input.itemId, input.unit,
        input.physicalQuantity, input.reservedRemaining, input.eligible],
      [row.position_id, row.handling_unit_id, delivery.lotId, delivery.itemId, 'г', '4', '4', true])
    }
    await checkComponents(fromWarehouse, [delivery.itemId])
    const after = await effects()
    assert.equal(after.authorizations.length, reserved.authorizations.length)
    assert.deepEqual(after.positions, reserved.positions)
    assert.deepEqual(after.reserves, reserved.reserves)
    assert.deepEqual(after.movements, reserved.movements)
    console.log('T03 PICK-4 start: one assigned operator confirmation, receipt recovered, same 4 + 4 g reserved, no draw.')

    // The operator selects PICK-4 explicitly. PICK-DELAYED is the same lot, with its own reservation.
    const drawKey = randomUUID()
    const draw = { versionId, reservationId: incoming.id, positionId: incoming.position_id,
      handlingUnitId: delivery.incomingUnit, lotId: delivery.lotId, physicalActionId: randomUUID(),
      expectedReservedRemaining: '4', quantity: '4', unit: 'г', remainingObserved: '0',
      lossObserved: '0', occurredAt: started.startedAt }
    const post = () => request('POST', '/operations/' + operationId + '/mixing-inputs/consume',
      { ...operator, 'idempotency-key': drawKey }, draw)
    const receipt = expect(await post(), 201)
    const { eventId: drawEvent, movementId, receivedAt } = receipt
    const payload = { ...draw, operationId, orderId, itemId: delivery.itemId,
      startAuthorizationId: fact.startAuthorizationId, movementId }
    assert.deepEqual(receipt, { ...payload, eventId: drawEvent, receivedAt, authorId: receiver, reservedRemaining: '0' })
    const drawn = await effects()
    assert.equal(drawn.movements.length, after.movements.length + 1)
    assert.deepEqual(drawn.positions, after.positions.map((p: { id: string }) =>
      p.id === draw.positionId ? { ...p, physical_quantity: 0 } : p))
    assert.deepEqual(drawn.reserves, after.reserves.map((r: { id: string }) =>
      r.id === draw.reservationId ? { ...r, remaining: 0 } : r))
    assert.deepEqual(expect(await post(), 201), receipt)
    assert.deepEqual(await effects(), drawn)

    const { rows: debits } = await owner.query(`
      SELECT e.event_id, e.author_id, e.original::jsonb AS original,
        e.original_hash=sha256(convert_to(e.original,'UTF8')) AS intact, m.id, m.quantity::text
      FROM stock_movements m JOIN physical_actions a USING (org_id,action_id)
      JOIN server_events e USING (org_id,event_id) JOIN event_processing p USING (event_id)
      WHERE m.org_id=$1 AND m.reservation_id=$2 AND m.position_id=$3 AND m.action_id=$4
        AND m.kind='consumption' AND e.kind='material_consumed' AND p.status='applied'`,
    [org, draw.reservationId, draw.positionId, draw.physicalActionId])
    assert.equal(debits.length, 1)
    const { original: saved, ...debit } = debits[0]
    assert.deepEqual(debit, { event_id: drawEvent, author_id: receiver, intact: true, id: movementId, quantity: '-4' })
    assert.deepEqual([saved.eventId, saved.requestId, saved.authorId, saved.payload], [drawEvent, drawKey, receiver, payload])
    console.log('T03 PICK-4 draw: one -4 g movement, original receipt replayed, PICK-DELAYED retains 4 g reserved.')

    // Only the used package needs confirmation, even though its reservation is now zero.
    const inputs = '/operations/' + operationId + '/mixing-inputs'
    await checkBases(inputs, receipt, [delivery.incomingUnit])
    const match = confirmation(receipt, '0')
    const matchKey = randomUUID()
    const confirmed = expect(await recordRemaining(inputs, match, matchKey), 201)
    assert.deepEqual(confirmed, { ...match, operationId, startAuthorizationId: fact.startAuthorizationId,
      authorId: receiver, eventId: confirmed.eventId, receivedAt: confirmed.receivedAt,
      remainingObserved: '0', lossObserved: '0', remeasured: false })
    assert.deepEqual(await effects(), drawn)
    assert.deepEqual(expect(await recordRemaining(inputs, match, matchKey), 201), confirmed)
    await checkBases(inputs, receipt, [])
    const sibling = sources.filter((s: { handlingUnitId: string }) => s.handlingUnitId === delivery.existingUnit)
    assert.deepEqual(expect(await request('GET', inputs, operator), 200), { ...context, sources: sibling })
    assert.deepEqual(await effects(), drawn)
    const { rows: confirmations } = await owner.query(`
      SELECT e.event_id, e.author_id, e.original::jsonb->'payload' AS payload
      FROM server_events e JOIN event_processing p USING (event_id)
      WHERE e.org_id=$1 AND e.kind='remaining_confirmed' AND p.status='applied'
        AND e.original::jsonb->>'startAuthorizationId'=$2`, [org, fact.startAuthorizationId])
    assert.deepEqual(confirmations, [{ event_id: confirmed.eventId, author_id: receiver, payload: match }])
    console.log('T03 PICK-4 remaining: zero confirmed once without remeasurement, PICK-DELAYED still reserved, no new movement.')
  }

  async function verifyComponentReview() {
    // Both lots already have applied consumption in other starts.
    const key = randomUUID()
    const start = expect(await confirm(twoInputs, key, expect(await send(twoInputs, key), 200)), 200)
    const context = { snapshot: undefined as string | undefined, versionId: twoInputs.version, startAuthorizationId: start.startAuthorizationId }
    const prepPath = '/operations/' + twoInputs.operation + '/mixing-preparations'
    expect(await request('POST', prepPath, { ...operator, 'idempotency-key': randomUUID() },
      preparationInput(twoInputs.version, start, fixture.lossItem)), 409, 'invalid_request')
    assert.deepEqual(expect(await request('GET', prepPath, readers.master), 200).observations, [])
    const submitBatch = (id = randomUUID(), access = operator, change = {}) =>
      request('POST', '/operations/' + twoInputs.operation + '/mixing-submissions',
        { ...access, 'idempotency-key': id }, { ...context, ...change })
    expect(await submitBatch(), 409, 'invalid_request')
    const inputs = '/operations/' + twoInputs.operation + '/mixing-inputs'
    const { sources } = expect(await request('GET', inputs, operator), 200)
    assert.equal(sources.length, 2)
    async function postDraw(lot: string, quantity: string, remaining: string, reserved?: string) {
      const source = sources.find((row: { lotId: string }) => row.lotId === lot)
      const input = { versionId: twoInputs.version, reservationId: source.reservationId, positionId: source.positionId,
        handlingUnitId: source.handlingUnitId, lotId: lot, physicalActionId: randomUUID(), unit: 'kg',
        expectedReservedRemaining: reserved ?? source.reservedRemaining, quantity, remainingObserved: remaining,
        lossObserved: '0', occurredAt: start.startedAt }
      const headers = { ...operator, 'idempotency-key': randomUUID() }
      const post = () => request('POST', inputs + '/consume', headers, input)
      const receipt = expect(await post(), 201)
      const before = await effects()
      assert.deepEqual(expect(await post(), 201), receipt)
      assert.deepEqual(await effects(), before)
      return receipt
    }
    const firstDraw = await postDraw(fixture.lossLot, '2', '0')
    const readings = await recordReviewReadings(twoInputs, start)
    const [viscosity, density, grind, solids, mass] = readings
    expect(await recordRemaining(inputs, confirmation(firstDraw, '0')), 201)
    await checkComponentReview([fixture.itemB])
    await checkMaster(viscosity.measurementId, true, [])
    expect(await submitBatch(), 409, 'invalid_request')
    const secondDraw = await postDraw(fixture.lotB, '1', '5')
    assert.equal(secondDraw.reservedRemaining, '5')
    const afterDraw = await effects()
    await checkMaster(viscosity.measurementId, false, ['remaining_confirmations'])

    // A new observation changes the effective viscosity, not the pending confirmation or the original reading.
    const newer = { ...viscosity, measurementId: randomUUID(), value: '1.2500', occurredAt: new Date().toISOString() }
    expect(await request('POST', '/operations/' + twoInputs.operation + '/measurements',
      { ...operator, 'idempotency-key': randomUUID() }, newer), 201)
    readings.push(newer)
    await checkMaster(newer.measurementId, false, ['remaining_confirmations'])
    expect(await submitBatch(), 409, 'invalid_request')
    expect(await recordRemaining(inputs, confirmation(secondDraw, '5')), 201)
    await checkMaster(newer.measurementId, false, [])
    assert.deepEqual(await effects(), afterDraw)
    console.log('§10 master journal: four indicators, mass, both viscosity readings, remaining gap cleared only by confirmation, still open.')
    await checkComponentReview([])
    console.log('§10 component review: missing second input, partial draw, separate starts, replay and read-only stock.')

    // Only the isolated fixture owner can simulate damage to an already posted debit.
    const setDebit = (quantity: string) => owner.query(
      'UPDATE stock_movements SET quantity=$2 WHERE id=$1', [secondDraw.movementId, quantity])
    await setDebit('-1.001')
    try {
      expect(await submitBatch(), 409, 'invalid_request')
    } finally {
      await setDebit('-1')
    }
    const snapshot = async () => expect(await read(operator, twoInputs.operation), 200).snapshot
    context.snapshot = await snapshot()
    const beforeSubmission = await effects()
    for (const access of [chief, readers.master, otherOperator]) {
      expect(await submitBatch(randomUUID(), access), 403, 'permission_denied')
    }
    expect(await submitBatch(randomUUID(), operator, { versionId: randomUUID() }), 409, 'version_stale')
    expect(await submitBatch(randomUUID(), operator, { startAuthorizationId: randomUUID() }), 409, 'version_stale')
    expect(await submitBatch(randomUUID(), operator, { authorId: receiver }), 400)
    const keys = [randomUUID(), randomUUID()]
    await owner.query(`ALTER TABLE command_idempotency ADD CONSTRAINT test_submission_failure
      CHECK (operation <> 'mixing_submitted')`)
    try {
      expect(await submitBatch(keys[0]), 503, 'storage_unavailable')
      const pending = await owner.query(`
        SELECT 1 FROM server_events WHERE org_id=$1 AND kind='mixing_submitted'
        UNION ALL SELECT 1 FROM security_audit WHERE org_id=$1 AND action='mixing_submitted'`, [org])
      assert.equal(pending.rowCount, 0)
      assert.deepEqual(await effects(), beforeSubmission)
    } finally {
      await owner.query('ALTER TABLE command_idempotency DROP CONSTRAINT test_submission_failure')
    }
    const review = async (access = readers.master) =>
      expect(await read(access, twoInputs.operation), 200).submissionReview
    assert.equal(await review(), undefined)
    const race = await Promise.all(keys.map(id => submitBatch(id)))
    const won = race.findIndex(r => r.statusCode === 201)
    assert.ok(won >= 0, race.map(r => r.body).join())
    expect(race[1 - won], 409, 'version_stale')
    const receipt = expect(race[won], 201)
    assert.deepEqual(expect(await submitBatch(keys[won]), 201), receipt)
    expect(await submitBatch(keys[won], operator, { versionId: randomUUID() }), 409, 'idempotency_mismatch')
    const submissions = async () => (await owner.query(`
      SELECT e.event_id,e.author_id,e.original,e.original_hash,e.received_at,p.status,
        (SELECT count(*)::int FROM security_audit WHERE org_id=e.org_id AND action=e.kind AND actor_id=e.author_id
          AND detail->>'eventId'=e.event_id::text) AS audits
      FROM server_events e LEFT JOIN event_processing p USING(event_id)
      WHERE e.org_id=$1 AND e.kind='mixing_submitted'`, [org])).rows
    const rows = await submissions()
    assert.equal(rows.length, 1)
    const [event] = rows
    assert.deepEqual(receipt, { versionId: context.versionId, startAuthorizationId: context.startAuthorizationId,
      operationId: twoInputs.operation, authorId: receiver,
      eventId: event.event_id, receivedAt: event.received_at.toISOString() })
    assert.deepEqual([event.author_id, event.status, event.audits], [receiver, 'applied', 1])
    assert.deepEqual(event.original_hash, hashSecret(event.original))
    const saved = JSON.parse(event.original)
    assert.deepEqual([saved.payload, saved.requestId], [context, keys[won]])
    assert.deepEqual(saved.latestDrawIds.sort(), [firstDraw.eventId, secondDraw.eventId].sort())
    assert.deepEqual(saved.readings.map((row: { measurementId: string }) => row.measurementId).sort(),
      [newer, density, grind, solids, mass].map(row => row.measurementId).sort())
    await checkMaster(newer.measurementId, false, [])
    const initial = { eventId: receipt.eventId, matchesSubmittedReadings: true, matchesSubmittedDraws: true, currentReadings: saved.readings }
    const masterJournal = async () => expect(await read(readers.master, twoInputs.operation), 200)
    assert.deepEqual((await masterJournal()).balance, { chargedMg: '3000000', differenceMg: '-2000000' })
    assert.equal((await masterJournal()).latestSubmission.stale, false)
    assert.deepEqual(await review(), initial)
    assert.deepEqual(await review(chief), initial)
    const replaceReceipt = (value: object) => owner.query(`
      UPDATE command_idempotency SET response=$3
      WHERE org_id=$1 AND operation='mixing_submitted' AND request_id=$2`, [org, keys[won], value])
    await replaceReceipt({ ...receipt, authorId: randomUUID() })
    try {
      assert.equal(await review(), undefined)
      assert.equal(await review(chief), undefined)
    } finally {
      await replaceReceipt(receipt)
    }
    assert.deepEqual(await review(), initial)
    assert.equal(await review(operator), undefined)
    for (const access of [readers.outsideMaster, readers.foreignChief]) {
      expect(await read(access, twoInputs.operation), 404, 'not_found')
    }
    assert.deepEqual(await effects(), beforeSubmission)
    console.log('§10 submission: assigned operator, two inputs, partial draw, one event and audit, replay, open and unchanged stock.')

    const extra = await postDraw(fixture.lotB, '1', '4', secondDraw.reservedRemaining)
    assert.equal(extra.reservedRemaining, '4')
    await checkMaster(newer.measurementId, false, ['remaining_confirmations'])
    const afterExtraDraw = await effects()
    expect(await submitBatch(), 409, 'version_stale')
    assert.deepEqual(expect(await submitBatch(keys[won]), 201), receipt)
    assert.deepEqual(await submissions(), rows)
    assert.deepEqual(await effects(), afterExtraDraw)
    console.log('§10 submitted batch: new draw pending confirmation, new key stale, original receipt and effects unchanged.')

    const stale = { ...initial, matchesSubmittedDraws: false }
    assert.deepEqual(await review(), stale)
    await checkDraws(false)
    expect(await recordRemaining(inputs, confirmation(extra, '4')), 201)
    await checkMaster(newer.measurementId, false, [])
    await checkDraws(true)
    // The superseded draw still contributes to the material balance.
    await setDebit('-1.001')
    try {
      assert.deepEqual(await review(chief), { ...stale, matchesSubmittedDraws: null })
      assert.deepEqual(expect(await submitBatch(keys[won]), 201), receipt)
    } finally {
      await setDebit('-1')
    }
    assert.deepEqual(await review(chief), stale)
    assert.deepEqual(await effects(), afterExtraDraw)
    console.log('§10 draw review: only the new draw needs confirmation, submitted draws still stale after confirmation.')

    async function checkDraws(confirmed: boolean) {
      const journal = expect(await read(readers.master, twoInputs.operation), 200)
      const expected = [firstDraw, extra].sort((a, b) => a.handlingUnitId.localeCompare(b.handlingUnitId))
      assert.deepEqual(journal.consumptionReview, { missingConsumptionItemIds: [],
        latestDraws: expected.map(draw => ({
          consumptionEventId: draw.eventId, remainingConfirmed: draw === firstDraw || confirmed,
        })) })
    }

    const path = '/operations/' + twoInputs.operation + '/measurements'
    const record = (suffix: string, body: object) =>
      request('POST', path + suffix, { ...operator, 'idempotency-key': randomUUID() }, body)
    const previous = await snapshot()
    const same = { ...newer, measurementId: randomUUID(), occurredAt: new Date().toISOString() }
    expect(await record('', same), 201)
    const unchanged = saved.readings.filter((r: { measurementId: string }) => r.measurementId !== newer.measurementId)
    const changed = (correctionId: string | null) => ({
      ...stale, matchesSubmittedReadings: false,
      currentReadings: [...unchanged, { measurementId: same.measurementId, correctionId }],
    })
    assert.deepEqual(await review(), changed(null))
    const edit = { measurementId: same.measurementId, oldValue: same.value, newValue: '1.26',
      reason: 'Исправлена опечатка', occurredAt: same.occurredAt }
    const first = expect(await record('/corrections', edit), 201)
    assert.deepEqual(await review(), changed(first.correctionId))
    const restored = expect(await record('/corrections', { ...edit, previousCorrectionId: first.correctionId,
      oldValue: edit.newValue, newValue: same.value, reason: 'Сверено с исходной записью' }), 201)
    assert.notEqual(restored.correctionId, first.correctionId)
    assert.deepEqual(await review(chief), changed(restored.correctionId))
    assert.equal((await masterJournal()).latestSubmission.stale, true)
    expect(await submitBatch(randomUUID(), operator, { snapshot: previous }), 409, 'version_stale')
    assert.deepEqual(expect(await submitBatch(keys[won]), 201), receipt)
    assert.deepEqual(await submissions(), rows)
    const updated = { snapshot: await snapshot() }
    const retry = randomUUID()
    const next = expect(await submitBatch(retry, operator, updated), 201)
    assert.deepEqual(expect(await submitBatch(retry, operator, updated), 201), next)
    expect(await submitBatch(randomUUID(), operator, updated), 409, 'version_stale')
    assert.deepEqual(expect(await submitBatch(keys[won]), 201), receipt)
    const latest = await masterJournal()
    assert.equal(latest.latestSubmission.eventId, next.eventId)
    assert.equal(latest.latestSubmission.revision, 2)
    assert.equal(latest.latestSubmission.stale, false)
    assert.deepEqual(latest.balance, { chargedMg: '4000000', differenceMg: '-3000000' })
    assert.equal((await submissions()).length, 2)
    const grams = { ...mass, measurementId: randomUUID(), unit: 'г', value: '4000.000000000000000001',
      occurredAt: new Date().toISOString() }
    expect(await record('', grams), 201)
    const reweighed = await masterJournal()
    assert.equal(reweighed.latestSubmission.stale, true)
    assert.equal(reweighed.balance.differenceMg, '0.000000000000001')
    const correctMass = (newValue: string) => record('/corrections', { measurementId: grams.measurementId,
      oldValue: grams.value, newValue, reason: 'Повторная сверка', occurredAt: grams.occurredAt })
    expect(await correctMass('-1'), 400)
    const beforeEdit = await snapshot()
    const edits = await Promise.all(['3999', '4001'].map(correctMass))
    assert.deepEqual(edits.map(r => r.statusCode).sort(), [201, 409])
    expect(await submitBatch(randomUUID(), operator, { snapshot: beforeEdit }), 409, 'version_stale')
    assert.equal((await masterJournal()).balance.differenceMg, edits[0].statusCode === 201 ? '-1000' : '1000')
    assert.deepEqual(await effects(), afterExtraDraw)
    const legacy = expect(await submitBatch(randomUUID(), operator, { snapshot: await snapshot() }), 201)
    expect(await request('POST', '/operations/' + twoInputs.operation + '/close', { ...chief, 'idempotency-key': randomUUID() },
      { versionId: twoInputs.version, submissionEventId: legacy.eventId, decision: 'close', locationId: fixture.location,
        lotNumber: 'legacy', packageCode: 'legacy', packageKind: 'Бак' }), 409, 'invalid_request')
    console.log('§10 submitted readings: same number, distinct observation and correction IDs, original preserved.')

    async function checkMaster(latestViscosity: string, missingFact: boolean, gaps: string[]) {
      const journal = expect(await read(readers.master, twoInputs.operation), 200)
      assert.deepEqual([journal.operationId, journal.versionId, journal.operationStatus],
        [twoInputs.operation, twoInputs.version, 'Операция не закрыта'])
      assert.deepEqual(journal.reviewGaps, gaps)
      assert.equal(journal.hasMissingConsumptionFact, missingFact)
      assert.deepEqual(journal.missingMixingIndicators, [])
      assert.deepEqual(journal.latestMeasurementIds, { viscosity: latestViscosity, density: density.measurementId,
        grind_fineness: grind.measurementId, dry_solids_fraction: solids.measurementId })
      assert.equal(journal.suspensionMassMeasurementId, mass.measurementId)
      assert.equal(journal.measurements.length, readings.length)
      for (const input of readings) {
        const row = journal.measurements.find((m: { measurementId: string }) => m.measurementId === input.measurementId)
        assert.ok(row)
        assert.deepEqual([row.authorId, row.value, row.unit], [receiver, input.value, input.unit])
        assert.deepEqual([row.mixingIndicator, row.measurementPurpose], 'mixingIndicator' in input
          ? [input.mixingIndicator, undefined] : [undefined, 'suspension_mass'])
      }
    }

    async function checkComponentReview(missing: string[]) {
      const before = await effects()
      await checkComponents(twoInputs, missing)
      for (const access of [chief, readers.master]) {
        const journal = expect(await read(access, twoInputs.operation), 200)
        assert.deepEqual(journal.reviewGaps, [])
        assert.equal(journal.operationStatus, 'Операция не закрыта')
        assert.equal(journal.hasMissingConsumptionFact, missing.length > 0)
        assert.equal(journal.missingConsumptionItemIds, undefined)
        assert.deepEqual(journal.consumptionReview.missingConsumptionItemIds, missing)
      }
      const own = expect(await read(operator, twoInputs.operation), 200)
      assert.deepEqual(own.indicatorUnits, { viscosity: 'Па·с', density: 'г/см³', grind_fineness: 'мкм', dry_solids_fraction: '%' })
      assert.equal(own.hasMissingConsumptionFact, undefined)
      assert.equal(own.consumptionReview, undefined)
      assert.deepEqual(await effects(), before)
    }
  }

  async function recordReviewReadings(batch: typeof first, start: { startAuthorizationId: string; startedAt: string }) {
    const readings = []
    for (const [mixingIndicator, unit] of [['viscosity', 'Па·с'], ['density', 'г/см³'],
      ['grind_fineness', 'мкм'], ['dry_solids_fraction', '%'], [undefined, 'kg']]) {
      const input = { measurementId: randomUUID(), versionId: batch.version,
        startAuthorizationId: start.startAuthorizationId, occurredAt: start.startedAt,
        parameter: 'Проба', unit, value: batch === failedBatch && mixingIndicator === 'density' ? '0.999999999999999999' : '1',
        sampleContext: mixingIndicator === 'density' ? { method: 'Тест' } : {},
        ...(mixingIndicator ? { mixingIndicator } : { measurementPurpose: 'suspension_mass' }) }
      const body = mixingIndicator ? input : { ...input, measurementId: input.measurementId.toUpperCase(),
        versionId: input.versionId.toUpperCase(), startAuthorizationId: input.startAuthorizationId.toUpperCase() }
      expect(await request('POST', '/operations/' + batch.operation + '/measurements',
        { ...operator, 'idempotency-key': randomUUID() }, body), 201)
      readings.push(input)
      if (mixingIndicator === 'dry_solids_fraction') await checkReview(batch.operation, ['suspension_mass', 'remaining_confirmations'])
    }
    await checkReview(batch.operation, ['remaining_confirmations'])
    return readings
  }

  function preparationInput(versionId: string, start: { startAuthorizationId: string; startedAt: string }, itemId: string) {
    return {
      versionId, startAuthorizationId: start.startAuthorizationId, itemId,
      occurredAt: start.startedAt, massBefore: '20.000', massAfter: '18.00', unit: 'kg',
      steps: [{ type: 'Сушка', mode: 'Учебный режим 1' }, { type: 'Просеивание' }],
    }
  }

  async function checkPreparation(start: { startAuthorizationId: string; startedAt: string }) {
    const operationId = preparation.operation
    const path = '/operations/' + operationId + '/mixing-preparations'
    const context = { operationId, versionId: preparation.version, startAuthorizationId: start.startAuthorizationId }
    const input = preparationInput(preparation.version, start, fixture.lossItem)
    const post = (key = randomUUID(), change = {}, access = operator) =>
      request('POST', path, { ...access, 'idempotency-key': key }, { ...input, ...change })
    const before = await effects()
    expect(await post(randomUUID(), { versionId: randomUUID() }), 409, 'version_stale')
    expect(await post(randomUUID(), { startAuthorizationId: randomUUID() }), 409, 'version_stale')
    expect(await post(randomUUID(), { itemId: fixture.itemB }), 409, 'invalid_request')
    expect(await post(randomUUID(), { occurredAt: oneMicrosecondBefore(start.startedAt) }), 400, 'invalid_request')
    expect(await post(randomUUID(), { steps: [] }), 400, 'invalid_request')
    assert.deepEqual(expect(await request('GET', path, operator), 200), { ...context, observations: [] })

    const keys = [randomUUID(), randomUUID()]
    const pair = await Promise.all(keys.map(key => post(key)))
    assert.deepEqual(pair.map(r => r.statusCode).sort(), [201, 409])
    const winner = pair.findIndex(r => r.statusCode === 201)
    expect(pair[1 - winner], 409, 'version_stale')
    const receipt = expect(pair[winner], 201)
    const { eventId, receivedAt } = receipt
    const key = keys[winner]
    assert.deepEqual(receipt, { ...context, itemId: input.itemId, authorId: receiver, eventId, receivedAt })
    assert.deepEqual(expect(await post(key), 201), receipt)
    expect(await post(key, { massAfter: '17' }), 409, 'idempotency_mismatch')
    for (const access of [otherOperator, readers.teammate, readers.master]) {
      expect(await post(key, {}, access), 403, 'permission_denied')
    }
    for (const access of [otherOperator, readers.teammate, readers.outsideMaster, readers.foreignChief]) {
      expect(await request('GET', path, access), 404, 'not_found')
    }
    for (const access of [operator, readers.master, chief]) {
      assert.deepEqual(expect(await request('GET', path, access), 200), {
        ...context, observations: [{ eventId, receivedAt, authorId: receiver, observation: input }],
      })
    }
    const mode = { versionId: input.versionId, startAuthorizationId: input.startAuthorizationId,
      itemId: input.itemId, occurredAt: input.occurredAt, observationEventId: eventId, stepNumber: 2, mode: 'Учебный режим 2' }
    const add = (id = randomUUID(), change = {}, access = operator) =>
      request('POST', path, { ...access, 'idempotency-key': id }, { ...mode, ...change })
    for (const access of [otherOperator, readers.teammate, readers.master, chief]) {
      expect(await add(randomUUID(), {}, access), 403, 'permission_denied')
    }
    expect(await add(key), 409, 'idempotency_mismatch')
    expect(await add(randomUUID(), { observationEventId: randomUUID() }), 404, 'not_found')
    expect(await add(randomUUID(), { startAuthorizationId: randomUUID() }), 409, 'version_stale')
    expect(await add(randomUUID(), { versionId: randomUUID() }), 409, 'version_stale')
    expect(await add(randomUUID(), { mode: '  ' }), 400, 'invalid_request')
    expect(await add(randomUUID(), { stepNumber: 0 }), 400, 'invalid_request')
    for (const stepNumber of [1, 3]) expect(await add(randomUUID(), { stepNumber }), 409, 'version_stale')
    const ids = [randomUUID(), randomUUID()]
    const race = await Promise.all(ids.map(id => add(id)))
    assert.deepEqual(race.map(r => r.statusCode).sort(), [201, 409])
    const won = race.findIndex(r => r.statusCode === 201)
    const added = expect(race[won], 201)
    expect(race[1 - won], 409, 'version_stale')
    assert.deepEqual(expect(await add(ids[won]), 201), added)
    expect(await add(ids[won], { mode: 'Иной режим' }), 409, 'idempotency_mismatch')
    assert.deepEqual(expect(await post(key), 201), receipt)
    assert.deepEqual(expect(await request('GET', path, readers.master), 200), {
      ...context, observations: [{ eventId, receivedAt, authorId: receiver, observation: input,
        modeAdditions: [{ eventId: added.eventId, authorId: receiver, receivedAt: added.receivedAt,
          stepNumber: 2, mode: mode.mode, occurredAt: mode.occurredAt }] }],
    })
    const additions = await owner.query(`
      SELECT e.event_id, e.author_id, e.original::jsonb->'payload' AS input, p.status,
        (SELECT count(*)::int FROM security_audit WHERE org_id=$1 AND action=e.kind) AS audits
      FROM server_events e JOIN event_processing p USING(event_id)
      WHERE e.org_id=$1 AND e.kind='preparation_mode_added'`, [org])
    assert.deepEqual(additions.rows, [{ event_id: added.eventId, author_id: receiver, input: mode, status: 'applied', audits: 1 }])
    console.log('§10 preparation mode: one supplement, own missing step only, original receipt and observation preserved.')
    const kind = 'component_preparation_recorded'
    const { rows } = await owner.query(`
      SELECT e.event_id, e.author_id, e.original, e.original_hash, p.status,
        (SELECT count(*)::int FROM security_audit WHERE org_id=$1 AND action=$2) AS audits
      FROM server_events e LEFT JOIN event_processing p USING(event_id) WHERE e.org_id=$1 AND e.kind=$2`, [org, kind])
    assert.equal(rows.length, 1)
    const [saved] = rows
    assert.deepEqual([saved.event_id, saved.author_id, saved.status, saved.audits], [eventId, receiver, 'applied', 1])
    assert.deepEqual(saved.original_hash, hashSecret(saved.original))
    const original = JSON.parse(saved.original)
    assert.deepEqual([original.requestId, original.authorId, original.operationId, original.payload], [key, receiver, operationId, input])
    assert.deepEqual(await effects(), before)
    console.log('§10 preparation: one original, partial steps, access, concurrent keys, replay and unchanged stock.')
  }

  async function verifyPreparationLoss() {
    // §30.7: the same reserved line covers both the input to the mix and preparation loss.
    const lossPosition = await inboundPosition(fixture.lossLot, 'T02-loss', 20)
    const lossStartKey = randomUUID()
    const lossGrant = expect(await send(preparation, lossStartKey, undefined, operator, preparation.version, '18'), 200)
    const lossStart = expect(await confirm(preparation, lossStartKey, lossGrant), 200)
    await checkPreparation(lossStart)
    const lossPath = '/operations/' + preparation.operation + '/mixing-inputs'
    const [source] = expect(await request('GET', lossPath, operator), 200).sources
    assert.deepEqual([source.positionId, source.physicalQuantity, source.reservedRemaining], [lossPosition, '20', '18'])
    const deliveryKeys = [randomUUID(), randomUUID()]
    const draw = { versionId: preparation.version, reservationId: source.reservationId, positionId: lossPosition,
      handlingUnitId: source.handlingUnitId, lotId: fixture.lossLot, physicalActionId: randomUUID(), unit: 'kg',
      expectedReservedRemaining: '18.00', quantity: '16.000', remainingObserved: '2.00', lossObserved: '2.0',
      lossReason: 'Просеивание', occurredAt: lossStart.startedAt }
    const submit = (change: object = {}, access = operator, key = deliveryKeys[0]) =>
      request('POST', lossPath + '/consume', { ...access, 'idempotency-key': key }, { ...draw, ...change })
    const balance = async () => (await owner.query(`
      SELECT p.physical_quantity::text AS physical,r.remaining::text AS reserved,
        count(m.id)::int AS movements,trim_scale(sum(m.quantity))::text AS delta
      FROM reservations r JOIN stock_positions p ON p.id=r.position_id
      LEFT JOIN stock_movements m ON m.reservation_id=r.id
      WHERE r.id=$1 AND p.id=$2 GROUP BY p.id,r.id`, [source.reservationId, lossPosition])).rows[0]
    expect(await submit({ occurredAt: oneMicrosecondBefore(lossStart.startedAt) }), 400, 'invalid_request')
    expect(await submit({}, otherOperator), 403, 'permission_denied')
    expect(await submit({ lossReason: '  ' }), 409)
    expect(await submit({ expectedReservedRemaining: undefined }), 409)
    expect(await submit({ expectedReservedRemaining: '19' }), 409, 'version_stale')
    expect(await submit({ remainingObserved: '2.000000000000000001' }), 409)
    expect(await submit({ lossObserved: '2.000000000000000001', remainingObserved: '1.999999999999999999' }), 409)
    await checkComponents(preparation, [fixture.lossItem])
    assert.deepEqual(await balance(), { physical: '20', reserved: '18', movements: 0, delta: null })
    // A6.6: two request keys for the same physical action, neither receipt known yet.
    const [first, second] = await Promise.all(deliveryKeys.map(key => submit({}, operator, key)))
    const applied = expect(first, 201)
    assert.deepEqual(expect(second, 201), applied)
    const { rows: originals } = await owner.query(`
      SELECT e.event_id, e.original::jsonb->>'requestId' AS key, ep.status
      FROM server_events e JOIN event_processing ep USING (event_id)
      WHERE e.org_id=$1 AND e.kind='material_consumed' AND e.original::jsonb->>'physicalActionId'=$2`,
    [org, draw.physicalActionId])
    assert.equal(originals.length, 1)
    const lossKey = originals[0].key
    assert.ok(deliveryKeys.includes(lossKey))
    assert.deepEqual([originals[0].event_id, originals[0].status], [applied.eventId, 'applied'])
    const { rows: receipts } = await owner.query(`
      SELECT request_id, status_code, response FROM command_idempotency
      WHERE org_id=$1 AND operation='material_consumed' AND request_id=ANY($2::uuid[])`, [org, deliveryKeys])
    assert.deepEqual(receipts.map(row => row.request_id).sort(), [...deliveryKeys].sort())
    assert.deepEqual(await balance(), { physical: '2', reserved: '0', movements: 1, delta: '-18' })
    for (const row of receipts) {
      assert.equal(row.status_code, 201)
      assert.deepEqual(row.response, applied)
      assert.deepEqual(expect(await submit({}, operator, row.request_id), 201), applied)
    }
    console.log('T02 preparation: concurrent first deliveries, two keys, one applied 16+2 event and one -18 kg debit.')
    // T02: an equal stock debit does not identify the split between input and loss.
    assert.deepEqual(expect(await submit({}, operator, randomUUID()), 201), applied)
    const splitKey = randomUUID()
    const changedSplit = { ...draw, quantity: '17.000', lossObserved: '1.0' }
    const conflict = expect(await submit(changedSplit, operator, splitKey), 409, 'idempotency_mismatch')
    assert.deepEqual(expect(await submit(changedSplit, operator, splitKey), 409), conflict)
    const { rows: variants } = await owner.query(`
      SELECT original,original_hash FROM event_variants WHERE event_id=$1`, [applied.eventId])
    assert.equal(variants.length, 1)
    assert.deepEqual(variants[0].original_hash, hashSecret(variants[0].original))
    const variant = JSON.parse(variants[0].original)
    assert.deepEqual([variant.requestId, variant.authorId, variant.operationId, variant.input],
      [splitKey, receiver, preparation.operation, changedSplit])
    const { rows: conflicts } = await owner.query(`
      SELECT actor_id FROM security_audit WHERE org_id=$1 AND action='material_consumption_conflict'
        AND detail->>'eventId'=$2`, [org, applied.eventId])
    assert.deepEqual(conflicts, [{ actor_id: receiver }])
    assert.deepEqual(await balance(), { physical: '2', reserved: '0', movements: 1, delta: '-18' })
    console.log('T02: 16+2 replayed under a new key, 17+1 rejected twice, one variant, one audit, one debit.')
    expect(await submit({ lossReason: 'Сушка' }, operator, lossKey), 409, 'idempotency_mismatch')
    assert.deepEqual(expect(await submit({}, operator, lossKey), 201), applied)
    await checkComponents(preparation, [])
    await checkComponents(preparation, [])
    await checkBases(lossPath, applied, [applied.handlingUnitId])
    await checkReview(preparation.operation, [...absentReadings, 'remaining_confirmations'])
    await recordReviewReadings(preparation, lossStart)
    const check = confirmation(applied, '2')
    const key = randomUUID()
    const result = expect(await recordRemaining(lossPath, check, key), 201)
    assert.deepEqual([result.remainingObserved, result.lossObserved, result.remeasured], ['2.00', '2.0', false])
    assert.deepEqual(expect(await recordRemaining(lossPath, check, key), 201), result)
    await checkBases(lossPath, applied, [])
    const beforeReview = await effects()
    const blocked = expect(await request('POST', '/operations/' + preparation.operation + '/mixing-submissions',
      { ...operator, 'idempotency-key': randomUUID() },
      { versionId: preparation.version, startAuthorizationId: lossStart.startAuthorizationId }), 409, 'invalid_request')
    assert.match(blocked.message, /без подготовки сырья/)
    assert.equal((await owner.query(`SELECT 1 FROM server_events WHERE org_id=$1 AND kind='mixing_submitted'
      AND original::jsonb->>'startAuthorizationId'=$2`, [org, lossStart.startAuthorizationId])).rowCount, 0)
    await checkReview(preparation.operation, [])
    await checkReview(winner.operation, ['mixing_indicators'])
    assert.equal(expect(await read(operator, preparation.operation), 200).reviewGaps, undefined)
    assert.deepEqual(await effects(), beforeReview)
    console.log('§10 review gaps: scoped readings, mass, latest confirmations, empty gaps still open, stock unchanged.')
    console.log('§9.3 remaining coverage: applied per latest draw and start, zero, pending, shared and exhausted packages.')
    console.log('§9.3 remaining: two mixes, exact match, remeasured zero, stale source, losses and replay.')
    assert.deepEqual(await balance(), { physical: '2', reserved: '0', movements: 1, delta: '-18' })
    const { rows: facts } = await owner.query(`
      SELECT e.original::jsonb AS original,e.original_hash=sha256(convert_to(e.original,'UTF8')) AS intact,
        s.reason,s.actor_id,m.id FROM stock_movements m JOIN physical_actions a USING (org_id,action_id)
      JOIN server_events e USING (org_id,event_id) JOIN security_audit s ON s.org_id=e.org_id
        AND s.action='material_consumed' AND s.detail->>'eventId'=e.event_id::text
      WHERE m.reservation_id=$1 AND m.action_id=$2`, [source.reservationId, draw.physicalActionId])
    assert.equal(facts.length, 1)
    const { original: saved, intact, reason, actor_id, id } = facts[0]
    assert.deepEqual([intact, saved.requestId, saved.authorId, reason, actor_id, id, applied.reservedRemaining],
      [true, lossKey, receiver, draw.lossReason, receiver, applied.movementId, '0'])
    for (const [field, value] of Object.entries(draw)) {
      assert.equal(saved.payload[field], value)
      assert.equal(applied[field], value)
    }
    console.log('T02 preparation: 20/18 kg, 16 consumed + 2 lost, 2/0 left, one movement after replay.')
  }
}
