import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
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

export async function correctDensity(owner: Pool, request: Request, operator: Headers, root: string,
  density: { measurementId: string; value: string }) {
  const { measurementId, value: oldValue } = density
  const input = { measurementId, oldValue, newValue: '1.01', reason: 'Исправлена плотность', occurredAt: new Date().toISOString() }
  const key = randomUUID()
  const send = (who = operator, id = key, lose = false) => request('POST', root + '/measurements/corrections',
    { ...who, 'idempotency-key': id }, input, lose)
  const original = async () => (await owner.query(`
    SELECT e.original,e.original_hash,e.author_id,m.occurred_at,m.original_value FROM measurements m
    JOIN server_events e USING (org_id,event_id) WHERE m.id=$1`, [measurementId])).rows
  const before = await original()
  assert.equal(before.length, 1)
  assert.deepEqual(before[0].original_hash, hashSecret(before[0].original))
  if (process.env.C218_TEST_TLS_DIR) await assert.rejects(send(operator, key, true), /Receipt lost after commit/)
  const receipt = expect(await send(), 201)
  assert.equal(receipt.replayed, !!process.env.C218_TEST_TLS_DIR)

  return async (check: { correctionId: string; value: string }, denied: Headers[], verifyBlocked: () => Promise<void>) => {
    assert.equal(check.correctionId, receipt.correctionId)
    assert.equal(check.value, input.newValue)
    assert.deepEqual(expect(await send(), 201), { ...receipt, replayed: true })
    for (const who of denied) expect(await send(who, randomUUID()), 403)
    assert.deepEqual(await original(), before)
    const setReason = (reason: string) => owner.query('UPDATE measurement_corrections SET reason=$2 WHERE id=$1',
      [receipt.correctionId, reason])
    await setReason('Не совпадает с оригиналом')
    try { await verifyBlocked() } finally { await setReason(input.reason) }
    const shift = (interval: string) => owner.query(
      'UPDATE measurements SET occurred_at=occurred_at+$2::interval WHERE id=$1', [measurementId, interval])
    await shift('1 microsecond')
    try { await verifyBlocked() } finally { await shift('-1 microsecond') }
    assert.deepEqual(await original(), before)
  }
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

export async function seedIssuedMix(tx: PoolClient, org: string, author: string, workshop: string,
  materials: { itemId: string; quantityPerBatch: string }[], mass: string,
  legacy = false, loss = false, mixOutputs?: { mixType: string; itemId: string; qcRequired: boolean }[]) {
  const stage = 'Учебный критический замес'
  const plan = { requirements: {
    operations: [{ stage, critical: true, requirements: 'Учебная рецептура' }],
    targets: [{ field: 'Показатель', mixingIndicator: legacy ? undefined : 'viscosity', unit: 'Па·с', value: '1' },
      ...(loss ? [
        { field: 'Помол', mixingIndicator: 'grind_fineness', unit: 'мкм', value: '1' },
        { field: 'Сухой остаток', mixingIndicator: 'dry_solids_fraction', unit: '%', value: '1' },
      ] : [])],
    criteria: [{ field: 'Показатель', mixingIndicator: legacy ? undefined : 'density', unit: 'г/см³', value: '1', comparison: 'min', method: 'Тест' }],
    materials, mixOutputs, stageDependencies: [], recipeBasis: { mass: '1', unit: 'kg' },
  }, route: { mixing: true, mixingStage: stage, batches: [{ mixType: mixOutputs?.[0].mixType, count: 1, mass, unit: 'kg' }] } }
  const [draft, event, order, version, operation] = Array.from({ length: 5 }, randomUUID)
  const spec = { title: 'Учебный T03', description: '' }
  const draftOriginal = JSON.stringify({ eventId: event, type: 'draft_saved', payload: { draftId: draft, spec } })
  await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,draft_id,original,original_hash,scope_revision)
    VALUES ($1,$2,$3,$4,$5,$6,0)`, [org, event, author, draft, draftOriginal, hashSecret(draftOriginal)])
  await tx.query(`INSERT INTO production_order_drafts (org_id,id,owner_id,revision,spec,updated_at,event_id)
    VALUES ($1,$2,$3,1,$4,clock_timestamp(),$5)`, [org, draft, author, spec, event])
  await tx.query(`INSERT INTO server_changes (org_id,owner_id,sequence,draft_id,draft_revision,data)
    SELECT $1,$2,COALESCE(max(sequence),0)+1,$3,1,$4 FROM server_changes WHERE (org_id,owner_id)=($1,$2)`,
  [org, author, draft, spec])
  await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [event])
  await tx.query(`INSERT INTO production_orders (org_id,id,number,draft_id,draft_revision,created_by,source,status)
    SELECT $1,$2,COALESCE(max(number),0)+1,$3,1,$4,'experimental','submitted' FROM production_orders WHERE org_id=$1`,
  [org, order, draft, author])
  await tx.query(`INSERT INTO production_order_versions (org_id,order_id,id,version,proposal,author_id,reason,snapshot)
    VALUES ($1,$2,$3,1,false,$4,'Учебная версия',$5)`, [org, order, version, author, { ...spec, plan, proposedItems: [] }])
  await tx.query("UPDATE production_orders SET status='approved',current_version_id=$2,approved_version_id=$2 WHERE id=$1", [order, version])
  await tx.query(`INSERT INTO order_decisions (org_id,order_id,version_id,action,reason,author_id)
    VALUES ($1,$2,$3,'force_approve','Учебное решение',$4)`, [org, order, version, author])
  await tx.query('INSERT INTO route_confirmations (org_id,order_id,version_id,author_id) VALUES ($1,$2,$3,$4)', [org, order, version, author])
  await tx.query('INSERT INTO operations (org_id,order_id,order_version_id,id,workshop_id,stage) VALUES ($1,$2,$3,$4,$5,$6)',
    [org, order, version, operation, workshop, stage])
  await tx.query('INSERT INTO operation_issues (org_id,order_id,order_version_id,operation_id,author_id) VALUES ($1,$2,$3,$4,$5)',
    [org, order, version, operation, author])
  return { operation, version, order }
}

export function outputDamageCommands(request: Request, operator: Headers, receiver: string, operatorDevice: string,
  signDamage: (input: Buffer) => string) {
  const endpoint = '/inventory/output-damage'
  const scan = (code: string, who = operator) => request('GET', endpoint + '?packageCode=' + code, who)
  function damage(row: Record<string, string>, id = randomUUID(), change = {}, lost = false) {
    const { positionId, locationId, sourceId, quantity, lotId, handlingUnitId, packageCode, unit } = row
    const input = { positionId, locationId, sourceId, quantity, reason: 'Трещина корпуса', lotId, handlingUnitId, packageCode, unit, ...change }
    const signature = signDamage(Buffer.from(['quality_hold_recorded', id, receiver, operatorDevice, ...Object.values(input)].join('\0')))
    return request('POST', endpoint, { ...operator, 'idempotency-key': id }, { ...input, deviceSignature: signature }, lost)
  }
  async function rejectInvalid(target: Record<string, string>) {
    for (const field of ['lotId', 'handlingUnitId', 'sourceId', 'packageCode', 'unit']) {
      expect(await damage(target, randomUUID(), { [field]: randomUUID() }), 409)
    }
    expect(await damage(target, randomUUID(), { locationId: randomUUID() }), 404)
    expect(await damage(target, randomUUID(), { quantity: '999' }), 409)
    expect(await damage(target, randomUUID(), { reason: ' ' }), 400)
    expect(await scan('T03-10'), 404)
    const id = randomUUID()
    expect(await request('POST', endpoint, { ...operator, 'idempotency-key': id }, {
      positionId: target.positionId, locationId: target.locationId, sourceId: target.sourceId, lotId: target.lotId,
      handlingUnitId: target.handlingUnitId, packageCode: target.packageCode, quantity: target.quantity, unit: target.unit,
      reason: 'Повреждение', deviceSignature: 'AA==',
    }), 403)
  }
  async function verifyDamage(full: Record<string, string>, chief: Headers, workshop: string,
    verifyQuality: (position: string, before: null, after: string, change: () => Promise<void>) => Promise<void>) {
    const eventId = randomUUID()
    async function withoutAccess() {
      const assign = (workshopIds: string[]) => request('PATCH', '/employees/' + receiver,
        { ...chief, 'idempotency-key': randomUUID() }, { workshopIds })
      expect(await assign([]), 200)
      expect(await damage(full, eventId), 404)
      expect(await assign([workshop]), 200)
    }
    await withoutAccess()
    if (process.env.C218_TEST_TLS_DIR) {
      await verifyQuality(full.positionId, null, 'output_damage', async () => {
        await assert.rejects(damage(full, eventId, {}, true), /Receipt lost after commit/)
      })
    } else expect(await damage(full, eventId), 200)
    await withoutAccess()
    assert.deepEqual(expect(await damage(full, eventId), 200), { eventId, processingStatus: 'applied' })
    expect(await damage(full, eventId, { reason: 'Замена' }), 409, 'idempotency_mismatch')
    expect(await damage(full), 409)
    expect(await scan(full.packageCode), 404)
    const [held] = expect(await request('GET', '/inventory?lotId=' + full.lotId, chief), 200)
    assert.deepEqual([held.qualityReason, held.physicalQuantity, held.isolatedQuantity, held.availableQuantity],
      ['output_damage', '1000', '1000', '0'])
  }
  return { scan, damage, rejectInvalid, verifyDamage }
}

// Each obstacle is independent of the production hold, both at disposition and at reserve.
export async function withRestrictions(owner: Pool, position: string, check: (reason: string) => Promise<void>) {
  for (const reason of ['isolation', 'output_damage', 'reserve_dispute']) {
    const { rows: [hold] } = await owner.query(`INSERT INTO quality_holds (org_id,position_id,reason)
      SELECT org_id,id,$2 FROM stock_positions WHERE id=$1 RETURNING id`, [position, reason])
    await check(reason)
    assert.equal((await owner.query('SELECT FROM active_quality_holds WHERE position_id=$1 AND reason=$2',
      [position, reason])).rowCount, 1)
    await owner.query('DELETE FROM quality_holds WHERE id=$1', [hold.id])
  }
  const { rows: [lot] } = await owner.query(`UPDATE lots SET original_expires_at=statement_timestamp()
    WHERE id=(SELECT lot_id FROM stock_positions WHERE id=$1) AND original_expires_at IS NULL RETURNING id`, [position])
  assert.ok(lot)
  await check('expired')
  assert.equal((await owner.query('UPDATE lots SET original_expires_at=NULL WHERE id=$1 AND original_expires_at<=now()', [lot.id])).rowCount, 1)
}

export async function verifyRechecks(owner: Pool, request: Request, readers: Record<string, Headers>, operator: Headers,
  chief: Headers, choices: () => Promise<string[]>, selected: string, negative: string, effects: () => Promise<unknown>,
  verifyRelease: (change: () => Promise<void>) => Promise<void>) {
  const before = await effects()
  const recheckPath = '/production-quality/rechecks'
  const qa = readers.localQa
  const history = async () => expect(await request('GET', recheckPath, qa), 200).outputs[0].history
  const [{ eventId: decisionId }] = await history()
  let previousId = decisionId
  const post = (body: object, who = qa, key = randomUUID(), lost = false) =>
    request('POST', recheckPath, { ...who, 'idempotency-key': key }, { decisionId, previousId, scope: 'full', reason: 'Протокол испытания', ...body }, lost)
  const program = { action: 'prepare', reason: 'Сплошной контроль плотности методом Тест' }
  const approve = { action: 'approve' }
  const release = { action: 'decide', conclusion: 'positive' }
  for (const who of [readers.foreignQa, readers.qa, readers.foreignChief]) {
    assert.deepEqual(expect(await request('GET', recheckPath, who), 200).outputs, [])
    expect(await post(program, who), 404)
  }
  for (const who of [operator, readers.master, readers.warehouse]) expect(await post(program, who), 403)
  expect(await post(program, readers.tech), 404)
  const { rows: [scope] } = await owner.query(`
    INSERT INTO employee_workshops (org_id,employee_id,workshop_id)
    SELECT e.org_id,t.id,o.workshop_id FROM server_events e
    JOIN operations o ON (o.org_id,o.id)=(e.org_id,(e.original::jsonb->>'operationId')::uuid)
    JOIN employees t ON t.org_id=e.org_id AND t.login='test-technologist'
    WHERE e.event_id=$1 RETURNING employee_id,workshop_id`, [decisionId])
  expect(await post(approve, readers.tech), 403)
  expect(await post({ ...program, scope: 'sample' }), 400)
  expect(await post({ ...program, quantity: '1' }), 400)
  expect(await post(release, chief), 409)
  for (const value of ['0.999999999999999999', '0.5', '1']) {
    const version = { ...program, decisionId: decisionId.toUpperCase(), previousId: previousId.toUpperCase() }
    const race = await Promise.all([post(version), post(version)])
    assert.deepEqual(race.map(r => r.statusCode).sort(), [201, 409])
    previousId = expect(race.find(r => r.statusCode === 201)!, 201).eventId
    const old = previousId
    previousId = expect(await post({ ...program, reason: 'Вся упаковка, метод Тест' }, readers.tech), 201).eventId
    expect(await post({ ...approve, previousId: old }, chief), 409)
    previousId = expect(await post(approve, chief), 201).eventId
    const measure = { occurredAt: new Date().toISOString(), action: 'measure', value }
    expect(await post(measure, chief), 403)
    expect(await post({ ...measure, occurredAt: '2020-01-01T00:00:00Z' }), 409)
    expect(await post(release), 409)
    const key = randomUUID()
    if (process.env.C218_TEST_TLS_DIR) await assert.rejects(post(measure, qa, key, true), /Receipt lost after commit/)
    const measured = expect(await post(measure, qa, key), 201)
    assert.deepEqual(expect(await post(measure, qa, key), 201), measured)
    expect(await post({ ...measure, value: '2' }, qa, key), 409, 'idempotency_mismatch')
    previousId = measured.eventId
    assert.deepEqual(await choices(), [selected])
    if (value !== '1') {
      expect(await post(release), 409)
      previousId = expect(await post({ action: 'decide', conclusion: 'negative' }), 201).eventId
      assert.deepEqual(await choices(), [selected])
    } else {
      await withRestrictions(owner, negative, async reason => {
        expect(await post(release, chief), 409, reason === 'expired' ? 'version_stale' : 'quality_restricted')
        assert.deepEqual(await choices(), [selected])
      })
      for (const who of [operator, readers.master, readers.tech]) expect(await post(release, who), 403)
      expect(await post(release, readers.foreignChief), 404)
      await verifyRelease(async () => {
        const decisions = await Promise.all([post(release, chief), post(release)])
        assert.deepEqual(decisions.map(r => r.statusCode).sort(), [201, 409])
      })
      assert.deepEqual(await choices(), [selected, negative].sort())
    }
  }
  await owner.query('DELETE FROM employee_workshops WHERE (employee_id,workshop_id)=($1,$2)', [scope.employee_id, scope.workshop_id])
  assert.deepEqual(expect(await request('GET', recheckPath, readers.tech), 200).outputs, [])
  assert.equal((await history()).length, 16)
  assert.deepEqual(await effects(), before)
}

export async function reuseOrders(request: Request, chief: Headers, readers: Record<string, Headers>,
  itemId: string, workshop: string, receiver: string, operator: Headers, effects: () => Promise<Ledger>) {
  const root = '/production-orders'
  const stage = 'Следующий замес'
  const cardId = randomUUID()
  const headers = (access = chief) => ({ ...access, 'idempotency-key': randomUUID() })
  const { versionId } = expect(await request('POST', root + '/tech-cards', headers(readers.tech), {
    cardId, code: 'T03-REUSE', reason: stage, requirements: {
      applicability: { product: stage, format: 'Тест', resultKind: 'intermediate', itemId },
      operations: [{ stage, critical: true, requirements: stage }], stageDependencies: [],
      materials: [{ itemId, quantityPerBatch: '1000', preparationRequired: false }],
      recipeBasis: { mass: '1', unit: 'kg' },
      mixOutputs: [{ mixType: 'Б', itemId, qcRequired: false }],
      targets: [{ field: 'Вязкость', mixingIndicator: 'viscosity', unit: 'Па·с', value: '1' },
        { field: 'Помол', mixingIndicator: 'grind_fineness', unit: 'мкм', value: '1' },
        { field: 'Сухой остаток', mixingIndicator: 'dry_solids_fraction', unit: '%', value: '1' }],
      criteria: [{ field: 'Плотность', mixingIndicator: 'density', unit: 'г/см³', value: '1', comparison: 'min', method: 'Тест' }],
    },
  }), 201)
  expect(await request('POST', root + '/tech-cards/' + cardId + '/versions/' + versionId + '/decision',
    headers(readers.tech), { action: 'publish', reason: stage }), 204)
  async function draft(positionId?: string) {
    const draftId = randomUUID()
    const selections = positionId ? [{ positionId, quantity: '1000', unit: 'g' }] : []
    expect(await request('PUT', root + '/drafts/' + draftId, headers(), { baseRevision: 0, spec: {
      title: stage, description: '', orderPlan: { source: { type: 'card', cardId, versionId },
        result: { quantity: '1000', unit: 'g' },
        route: { mixing: true, batches: [{ mixType: 'Б', mass: '1', unit: 'kg', count: 1 }], selections } },
    } }), 200)
    return { draftId, draftRevision: 1, mixingStage: stage }
  }
  const candidate = await draft()
  const validate = (access = chief) => request('POST', root + '/validate', access, candidate)
  expect(await validate(readers.foreignChief), 404)
  expect(await validate(readers.tech), 403)
  async function choices() {
    const checked = expect(await validate(), 200)
    if (checked.suspensionProposal) assert.deepEqual(checked.suspensionProposal.stages, [stage])
    else assert.ok(checked.routeBlockers.length)
    return (checked.suspensionProposal?.choices ?? []).map((row: { positionId: string }) => row.positionId).sort()
  }
  async function submit(positionId: string) {
    const orderId = randomUUID()
    const order = expect(await request('POST', root, headers(), { ...await draft(positionId), orderId }), 201)
    const baseVersionId = order.currentVersionId
    const path = root + '/' + orderId
    return { orderId, path, baseVersionId, approve: () => request('POST', path + '/decision',
      headers(readers.tech), { baseVersionId, action: 'approve' }) }
  }
  async function prepare(source: string) {
    const { orderId, path, baseVersionId, approve } = await submit(source)
    expect(await approve(), 200)
    const operation = randomUUID()
    expect(await request('PUT', path + '/route', headers(), { baseVersionId, selectedInputs: [],
      operations: [{ operationId: operation, stage, workshopId: workshop, predecessorIds: [] }] }), 200)
    expect(await request('PUT', path + '/operations/' + operation + '/issue', headers(), { baseVersionId }), 200)
    expect(await request('POST', '/operations/' + operation + '/assignment', headers(),
      { employeeId: receiver, reason: stage }), 200)
    return { order: orderId, version: baseVersionId, operation }
  }
  async function consumeOutput(batch: { operation: string; version: string }, produced: Output & { positionId: string },
    startedAt: string, deliver: ReturnType<typeof operatorDelivery>, deniedActors: Headers[],
    substitute: { positionId: string } | { handlingUnitId: string }) {
    const selected = produced.positionId
    const beforeDraw = await effects()
    const inputs = '/operations/' + batch.operation + '/mixing-inputs'
    const sources = expect(await request('GET', inputs, operator), 200).sources
    assert.equal(sources.length, 1)
    const [source] = sources
    assert.deepEqual([source.positionId, source.handlingUnitId, source.lotId, source.itemId, source.unit,
      source.reservedRemaining, source.physicalQuantity, source.eligible],
    [selected, produced.handlingUnitId, produced.outputLotId, itemId, 'g', '1000', '1000', true])

    const draw = { versionId: batch.version, reservationId: source.reservationId, positionId: selected,
      handlingUnitId: produced.handlingUnitId, lotId: produced.outputLotId, physicalActionId: randomUUID(),
      expectedReservedRemaining: '1000', unit: 'g', quantity: '1000', remainingObserved: '0',
      lossObserved: '0', occurredAt: startedAt }
    const consume = inputs + '/consume'
    for (const actor of deniedActors) expect(await request('POST', consume, headers(actor), draw), 403)
    expect(await request('POST', consume, headers(operator), { ...draw, ...substitute }), 409, 'version_stale')
    assert.deepEqual(await effects(), beforeDraw)
    const { receipt: debit } = await deliver(consume, draw)
    assert.equal(debit.reservedRemaining, '0')
    assert.deepEqual(expect(await request('POST', consume, headers(operator), draw), 201), debit)
    const spent = await effects()
    assert.deepEqual(spent.authorizations, beforeDraw.authorizations)
    assert.deepEqual(spent.positions, beforeDraw.positions.map(p =>
      p.id === selected ? { ...p, physical_quantity: 0 } : p))
    assert.deepEqual(spent.reserves, beforeDraw.reserves.map(r =>
      r.id === debit.reservationId ? { ...r, remaining: 0 } : r))
    assert.deepEqual(spent.movements.filter(m => m.id !== debit.movementId), beforeDraw.movements)
    assert.equal(spent.movements.length, beforeDraw.movements.length + 1)
    return debit
  }
  return { root, stage, headers, choices, submit, prepare, consumeOutput }
}

export async function checkClosedDensity(owner: Pool, request: Request, root: string, operator: Headers, otherOperator: Headers, chief: Headers,
  readers: { master: Headers; localQa: Headers; foreignQa: Headers; qa: Headers },
  reviewed: { positionId: string; source: { versionId: string }; checks: { measurementId: string; value: string }[] }, negative: boolean,
  decide: (id?: ReturnType<typeof randomUUID>, change?: object) => Promise<Response>,
  queue: () => Promise<{ checks: { value: string }[]; source: { densityApprovalId: string } }[]>,
  inventory: () => Promise<{ availableQuantity: string }[]>) {
  const post = (suffix: string, input: object, access: Headers, id = randomUUID()) =>
    request('POST', root + suffix, { ...access, 'idempotency-key': id }, input)
  const check = reviewed.checks[0]
  const changes = async (who: Headers) => expect(await request('GET', '/production-quality/density', who), 200).outputs
  const [own] = await changes(operator)
  assert.deepEqual(own.source, reviewed.source)
  assert.deepEqual(own.checks[0], check)
  assert.deepEqual(await changes(otherOperator), [])
  // Fork the synthetic Android fixture before either writer. No changes to the contract race below.
  if (!negative && process.env.MF_DENSITY_CONTAINER) {
    execFileSync('docker', ['exec', process.env.MF_DENSITY_CONTAINER, 'pg_dump', '-U', 'postgres',
      '-Fc', '-f', '/tmp/density.dump', 'mf_density_seed'])
  }
  const proposal = { ...reviewed.source, measurementId: check.measurementId, oldValue: check.value,
    newValue: negative ? '0.777' : '1.03', reason: 'Ошибка переноса показания' }
  const key = randomUUID()
  const propose = (who = operator, change = {}) => post('/density', { ...proposal, ...change }, who, key)
  for (const who of [otherOperator, chief, readers.localQa, readers.master]) expect(await propose(who), 403)
  expect(await propose(operator, { oldValue: '5' }), 409)
  expect(await propose(operator, { newValue: check.value + '0' }), 409)
  expect(await propose(operator, { reason: ' ' }), 400)
  expect(await propose(operator, { quantity: '500' }), 400)
  expect(await propose(operator, { versionId: randomUUID() }), 409)
  if (process.env.C218_TEST_TLS_DIR) await assert.rejects(request('POST', root + '/density',
    { ...operator, 'idempotency-key': key }, proposal, true), /Receipt lost after commit/)
  const offered = expect(await propose(), 201)
  assert.deepEqual(expect(await propose(), 201), offered)
  expect(await propose(operator, { reason: 'Подмена' }), 409)
  expect(await decide(), 409)
  assert.deepEqual(await changes(readers.foreignQa), [])
  const [row] = await changes(chief)
  assert.deepEqual(await changes(readers.localQa), [row])
  assert.equal(row.density.proposal.body.passed, !negative)
  const approval = { ...reviewed.source, proposalId: offered.eventId, proposalHash: row.density.proposal.hash }
  const approve = (who: Headers, change = {}) => post('/density', { ...approval, ...change }, who)
  expect(await approve(operator), 403)
  assert.deepEqual(await changes(readers.qa), [])
  expect(await approve(readers.qa), 404)
  expect(await approve(readers.foreignQa), 404)
  expect(await approve(chief, { proposalId: randomUUID() }), 409)
  expect(await approve(chief, { proposalHash: '0'.repeat(64) }), 409)
  if (!negative) {
    await withRestrictions(owner, reviewed.positionId, async () => {
      expect(await approve(chief), 409)
      assert.deepEqual(await changes(chief), [])
    })
    const { rows: [plan] } = await owner.query('SELECT snapshot FROM production_order_versions WHERE id=$1', [reviewed.source.versionId])
    const replace = (value: object) => owner.query('UPDATE production_order_versions SET snapshot=$2 WHERE id=$1',
      [reviewed.source.versionId, value])
    const altered = structuredClone(plan.snapshot)
    altered.plan.requirements.criteria[0].value = '1.04'
    await replace(altered)
    try { expect(await approve(chief), 409) } finally { await replace(plan.snapshot) }
  }
  const actors = [chief, readers.localQa]
  const keys = actors.map(() => randomUUID())
  const submit = (index: number) => post('/density', approval, actors[index], keys[index])
  const race = await Promise.all([submit(0), submit(1)])
  assert.deepEqual(race.map(r => r.statusCode).sort(), [201, 409])
  const winner = race.findIndex(r => r.statusCode === 201)
  const approved = expect(race[winner], 201)
  assert.deepEqual(expect(await submit(winner), 201), approved)
  expect(await approve(chief), 409)
  assert.deepEqual(await changes(chief), [])
  expect(await decide(), 409)
  expect(await decide(randomUUID(), { densityApprovalId: randomUUID() }), 409)
  assert.equal((await inventory())[0].availableQuantity, '0')
  const [updated] = await queue()
  assert.equal(updated.checks[0].value, proposal.newValue)
  assert.equal(updated.source.densityApprovalId, approved.eventId)
  if (negative) expect(await decide(randomUUID(), { densityApprovalId: approved.eventId, conclusion: 'positive' }), 409, 'invalid_request')
  return approved.eventId
}
