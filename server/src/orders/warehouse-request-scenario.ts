import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { readFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { canonicalJson, hashPassword, hashSecret, transaction } from '../db.js'
import { expect, seedIssuedMix, type RawReceipt, type Stockkeeper } from './production-chain-scenario.js'
import { verifyCriticalStart } from './critical-start-scenario.js'

type Headers = Record<string, string>
export type Response = Pick<LightMyRequestResponse, 'statusCode' | 'headers' | 'body' | 'json'>

export async function openWarehouseScenarioApp(
  build: (https?: { key: Buffer; cert: Buffer }, warningSeconds?: string) => Promise<FastifyInstance>,
) {
  const tlsDirectory = process.env.C218_TEST_TLS_DIR
  const https = tlsDirectory ? {
    key: await readFile(join(tlsDirectory, 'key.pem')), cert: await readFile(join(tlsDirectory, 'cert.pem')),
  } : undefined
  const app = await build(https, '1')
  async function freshQueue(headers: Headers, seconds?: string) {
    const fresh = await build(https, seconds)
    try {
      const read = scenarioRequests(fresh, https?.cert)
      return expect(await read('GET', '/inventory/warehouse-transfers', headers), 200)
    } finally {
      await fresh.close()
    }
  }
  const warehouseScenarioRequest = scenarioRequests(app, https?.cert)
  async function replayTogether(path: string, key: Headers, body: object, status: number) {
    const fresh = await build(https)
    try {
      const retry = scenarioRequests(fresh, https?.cert)
      const [original, restarted] = await Promise.all([
        warehouseScenarioRequest('POST', path, key, body), retry('POST', path, key, body),
      ])
      const receipt = expect(restarted, status)
      assert.deepEqual(expect(original, status), receipt)
      return receipt
    } finally { await fresh.close() }
  }
  async function raceAndReplay(path: string, actors: [Headers, Headers], body: object, status: number, conflict?: string,
    proof?: (key: string, index: number) => string) {
    const keys = actors.map(header)
    const inputs = keys.map((key, index) => proof ? { ...body, deviceSignature: proof(key['idempotency-key'], index) } : body)
    const responses = await Promise.all(keys.map((key, index) =>
      warehouseScenarioRequest('POST', path, key, inputs[index], !!https).catch(error => {
        assert.match(error.message, /Receipt lost after commit/)
        return undefined
      })))
    const winner = responses.findIndex(response => https ? !response : response?.statusCode === status)
    assert.ok(winner >= 0, responses.map(response => response?.body).join())
    expect(responses[1 - winner]!, 409, conflict)
    const key = keys[winner]
    const ack = await replayTogether(path, key, inputs[winner], status)
    if (!https) assert.deepEqual(ack, expect(responses[winner]!, status))
    return { winner, key, ack }
  }
  const production = await build(https)
  app.addHook('onClose', async () => production.close())
  return { app, replayTogether, raceAndReplay, warehouseScenarioRequest, freshQueue,
    productionRequest: scenarioRequests(production, https?.cert) }
}

function scenarioRequests(app: FastifyInstance, ca?: Buffer) {
  let scenarioOrigin: Promise<string> | undefined
  const path = (segment: string) => '/api/v1' + segment
  return async (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH', segment: string, headers?: Record<string, string>, body?: object, loseReceipt = false,
  ): Promise<Response> => {
    if (!ca) return app.inject({ method, url: path(segment), payload: body, headers, remoteAddress: '192.0.2.24' })
    const origin = await (scenarioOrigin ??= app.listen({ host: '127.0.0.1', port: 0 }))
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body)
      const outgoing = httpsRequest(origin + path(segment), {
        method, ca, headers: data === undefined ? headers
          : { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      }, incoming => {
        if (loseReceipt && (incoming.statusCode === 201 || incoming.statusCode === 200)) {
          incoming.destroy()
          return reject(new Error('Receipt lost after commit'))
        }
        incoming.setEncoding('utf8')
        let response = ''
        incoming.on('data', chunk => { response += chunk })
        incoming.on('error', reject)
        incoming.on('end', () => resolve({
          statusCode: incoming.statusCode!, headers: incoming.headers, body: response, json: () => JSON.parse(response),
        }))
      }).on('error', reject)
      outgoing.end(data)
    })
  }
}

export async function verifyWarehouseMaterialRequests({
  owner, organizationId, otherOrg, firstOperation, secondOperation, firstSite, secondSite, materialId, chief, foreignChief, tech, browserOrigin, freshQueue, verifyReceiptSignal, request, productionRequest, verifySignals, verifyAssignments, verifyQuality, receiveRaw,
}: {
  owner: Pool; organizationId: string; otherOrg: string; firstOperation: string; secondOperation: string;
  firstSite: string; secondSite: string; materialId: string; chief: Headers; foreignChief: Headers; tech: Headers;
  browserOrigin: string;
  freshQueue: (headers: Headers, seconds?: string) => Promise<{ overdueReceipts?: unknown[] }>;
  verifyReceiptSignal: (actor: Headers, others: Headers[], change: () => Promise<void>, resolved: () => Promise<boolean>) => Promise<void>;
  verifyAssignments: ReturnType<typeof import('../sync/signals-scenario.js').verifySignals>['verifyAssignments'];
  verifyQuality: ReturnType<typeof import('../sync/signals-scenario.js').verifySignals>['verifyQuality'];
  verifySignals: (actor: { author: string; access: Headers }, others: Headers[]) => Promise<void>;
  receiveRaw: (stockkeeper: Stockkeeper, itemId: string, locationId: string) => Promise<RawReceipt>;
  productionRequest: ReturnType<typeof scenarioRequests>;
  request: (method: 'GET' | 'POST' | 'PATCH', path: string, access?: Headers, body?: object) => Promise<Response>;
}) {
  async function login(organizationId: string, login: string, password: string) {
    const response = await request('POST', '/auth/login', { origin: browserOrigin }, { organizationId, login, password })
    const session = expect(response, 200)
    const header = response.headers['set-cookie']
    if (Array.isArray(header)) assert.equal(header.length, 1)
    const cookie = Array.isArray(header) ? header[0] : header
    assert.ok(cookie)
    return { cookie: cookie.split(';')[0], origin: browserOrigin, 'x-csrf-token': session.csrfToken }
  }
  const loginRecipient = (org: string, role: string, workshop?: string, existing?: string, send = request) =>
    deviceLogin(owner, send, org, role, workshop, existing)

  const warehouse = await login(organizationId, 'test-warehouse', 'Synthetic-Role-warehouse-Changed')
  const qa = await login(organizationId, 'test-qa', 'Synthetic-Role-qa-Changed')
  const url = '/inventory/material-requests'
  const read = (access?: Headers) => request('GET', url, access)
  assert.deepEqual(expect(await read(warehouse), 200), [])

  const workshops = expect(await request('GET', '/workshops', chief), 200)
  const first = workshops.find((row: { workshopId: string }) => row.workshopId === firstSite)
  const second = workshops.find((row: { workshopId: string }) => row.workshopId === secondSite)
  assert.ok(first && second && firstSite !== secondSite)
  const scope = (await owner.query(`
    SELECT ew.workshop_id FROM employee_workshops ew
    JOIN employees e ON (e.org_id,e.id)=(ew.org_id,ew.employee_id)
    WHERE (e.org_id,e.login)=($1,'test-warehouse')`, [organizationId])).rows
  assert.equal(scope.length, 1)
  assert.notEqual(scope[0].workshop_id, secondSite)

  // Seed immutable receipts for two issued operations. This scenario exercises warehouse reading.
  const material = { itemId: materialId, quantity: '8', unit: 'г' }
  for (const [operation, at] of [[firstOperation, '2026-01-01T10:00:00.000Z'],
    [secondOperation, '2026-01-01T11:00:00.000Z']]) {
    await owner.query(`
      INSERT INTO material_requests (org_id,order_id,order_version_id,operation_id,author_id,at,materials)
      SELECT org_id,order_id,order_version_id,operation_id,author_id,$2,$3
      FROM operation_issues WHERE (org_id,operation_id)=($1,$4)`,
    [organizationId, at, JSON.stringify([material]), operation])
  }

  const foreignPassword = 'Synthetic-Foreign-Warehouse'
  await owner.query(`
    INSERT INTO employees (org_id,id,login,name,role,password_hash,must_change_password)
    VALUES ($1,$2,'warehouse','Чужой кладовщик','warehouse',$3,false)`,
  [otherOrg, randomUUID(), await hashPassword(foreignPassword)])
  const foreignWarehouse = await login(otherOrg, 'warehouse', foreignPassword)

  const state = async () => (await owner.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM stock_positions p) AS positions,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM stock_movements m) AS movements,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM reservations r) AS reservations,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.operation_id) FROM material_requests r) AS requests,
    (SELECT jsonb_agg(to_jsonb(h) ORDER BY h.position_id,h.reason) FROM active_quality_holds h) AS holds,
    (SELECT count(*) FROM security_audit) AS audit,
    (SELECT count(*) FROM command_idempotency) AS commands`)).rows[0]
  const beforeRead = await state()
  const result = await read(warehouse)
  assert.equal(result.headers['cache-control'], 'no-store')
  const expected = [
    [secondOperation, second.code, '2026-01-01T11:00:00.000Z', [material]],
    [firstOperation, first.code, '2026-01-01T10:00:00.000Z', [material]],
  ]
  const rows = expect(result, 200)
  assert.deepEqual(rows.map((row: { operationId: string; workshopCode: string; at: string; materials: unknown }) =>
    [row.operationId, row.workshopCode, row.at, row.materials]), expected)
  for (const row of rows) {
    assert.match(row.orderNumber, /^\d+$/)
    assert.deepEqual(Object.keys(row).sort(), ['at', 'materials', 'operationId', 'orderNumber', 'workshopCode'])
  }
  assert.deepEqual(expect(await read(warehouse), 200), rows)
  assert.deepEqual(expect(await read(foreignWarehouse), 200), [])
  expect(await read(qa), 403, 'permission_denied')
  expect(await read(chief), 403, 'permission_denied')
  expect(await read(tech), 403, 'permission_denied')
  expect(await read(), 401)
  expect(await request('POST', url, warehouse), 404)
  assert.deepEqual(await state(), beforeRead)

  const optionsPath = url + '/' + firstOperation + '/package-options'
  const options = (access?: Headers) => request('GET', optionsPath, access)
  expect(await options(warehouse), 409, 'warehouse_not_configured')
  expect(await options(qa), 403, 'permission_denied')
  expect(await options(chief), 403, 'permission_denied')
  expect(await options(foreignWarehouse), 404, 'not_found')
  expect(await options(), 401)
  expect(await request('POST', optionsPath, warehouse), 404)
  assert.deepEqual(await state(), beforeRead)

  const [central, foreignCentral, room, shelf] = Array.from({ length: 4 }, randomUUID)
  await owner.query(`INSERT INTO workshops (org_id,id,code) VALUES ($1,$2,' Склад '),($3,$4,'Склад')`,
    [organizationId, central, otherOrg, foreignCentral])
  await owner.query(`INSERT INTO locations (org_id,id,workshop_id,code)
    VALUES ($1,$2,$3,'Полка подбора'),($1,$4,$5,'Комната замеса')`, [organizationId, shelf, central, room, firstSite])
  const { rows: [author] } = await owner.query(`SELECT author_id FROM material_requests WHERE (org_id,operation_id)=($1,$2)`,
    [organizationId, firstOperation])
  const [event, action, lot, expiredLot] = Array.from({ length: 4 }, randomUUID)
  const original = JSON.stringify({ type: 'inventory_inbound', eventId: event })
  await owner.query(`INSERT INTO server_events (org_id,event_id,author_id,kind,original,original_hash,scope_revision)
    VALUES ($1,$2,$3,'inventory_inbound',$4,$5,0)`, [organizationId, event, author.author_id, original, hashSecret(original)])
  await owner.query(`INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)`,
    [organizationId, action, event, hashSecret(original)])
  await owner.query(`INSERT INTO lots
    (org_id,id,item_id,number,manufacturer,input_check_required,created_event_id,original_expires_at)
    VALUES ($1,$2,$3,'Учебная партия подбора','Test',false,$4,NULL),
           ($1,$5,$3,'Просроченная учебная партия','Test',false,$4,'2000-01-01T00:00:00Z')`,
  [organizationId, lot, materialId, event, expiredLot])
  const optionsFixture = await seedPackageOptions(owner, { org: organizationId, action, lot, expiredLot, shelf, room })
  const stocked = await state()
  const preview = await options(warehouse)
  assert.equal(preview.headers['cache-control'], 'no-store')
  const proposal = expect(preview, 200)
  assert.deepEqual(proposal, { packages: optionsFixture.map(({ id, code, physical }) => ({
    itemId: materialId, handlingUnitId: id, packageCode: code, lotNumber: 'Учебная партия подбора',
    locationCode: 'Полка подбора', quantity: physical, unit: 'г',
  })) })
  assert.deepEqual(expect(await options(warehouse), 200), proposal)
  expect(await options(foreignWarehouse), 404, 'not_found')
  expect(await request('GET', url + '/' + randomUUID() + '/package-options', warehouse), 404, 'not_found')
  const ambiguous = randomUUID()
  await owner.query(`INSERT INTO workshops (org_id,id,code) VALUES ($1,$2,'СКЛАД')`, [organizationId, ambiguous])
  expect(await options(warehouse), 409, 'warehouse_ambiguous')
  await owner.query('DELETE FROM workshops WHERE (org_id,id)=($1,$2)', [organizationId, ambiguous])
  assert.deepEqual(await state(), stocked)

  const path = url + '/' + secondOperation + '/dispatches'
  const ids = optionsFixture.filter(row => row.code !== 'PICK-DAMAGE').map(row => row.id)
  const damaged = optionsFixture.find(row => row.code === 'PICK-DAMAGE')!
  const dispatch = (handlingUnitIds: string[], access?: Headers, key = randomUUID()) => request('POST', path,
    access && { ...access, 'idempotency-key': key }, { handlingUnitIds })
  expect(await dispatch(ids, qa), 403)
  expect(await dispatch(ids, chief), 403)
  expect(await dispatch(ids, foreignWarehouse), 404, 'not_found')
  expect(await dispatch([ids[0], ids[0].toUpperCase()], warehouse), 400)
  const excluded = (await owner.query<{ code: string; id: string }>(`
    SELECT code,id FROM handling_units WHERE org_id=$1
      AND code IN ('PICK-ROOM','PICK-PARTIAL','PICK-EXPIRED','PICK-HOLD','PICK-RESERVED') ORDER BY code`,
  [organizationId])).rows
  assert.equal(excluded.length, 5)
  for (const row of excluded) {
    expect(await dispatch([ids[0], row.id], warehouse), 409, 'insufficient_quantity')
  }
  assert.deepEqual(await state(), stocked)

  const stockSnapshot = () => request('GET', '/inventory/snapshot', warehouse)
  const damagedRow = expect(await stockSnapshot(), 200).positions.find((row: { handlingUnitId: string }) => row.handlingUnitId === damaged.id)
  assert.equal(damagedRow.canMarkWarehouseDamage, true)
  const marker = '/inventory/positions/' + damagedRow.positionId + '/damage'
  const damageKey = randomUUID()
  const note = 'Учебное повреждение: трещина'
  const mark = (target: string, access: Headers, key = randomUUID(), description = note) =>
    request('POST', target, { ...access, 'idempotency-key': key }, { description })
  expect(await mark(marker, warehouse, randomUUID(), '  '), 400)
  expect(await mark(marker, qa), 403)
  expect(await mark(marker, chief), 403)
  expect(await mark(marker, foreignWarehouse), 404)
  const { rows: [outsideWarehouse] } = await owner.query('SELECT id FROM stock_positions WHERE (org_id,location_id)=($1,$2)', [organizationId, room])
  expect(await mark('/inventory/positions/' + outsideWarehouse.id + '/damage', warehouse), 404)
  assert.deepEqual(await state(), stocked)

  expect(await mark(marker, warehouse, damageKey), 204)
  expect(await mark(marker, warehouse, damageKey), 204)
  expect(await mark(marker, warehouse, damageKey, 'Другая причина'), 409, 'idempotency_mismatch')
  expect(await mark(marker, warehouse), 204)
  const afterMark = await state()
  assert.deepEqual(afterMark.positions, stocked.positions)
  assert.deepEqual(afterMark.movements, stocked.movements)
  assert.deepEqual(afterMark.reservations, stocked.reservations)
  assert.deepEqual(afterMark.requests, stocked.requests)
  assert.equal((await owner.query("SELECT 1 FROM quality_holds WHERE position_id=$1 AND reason='warehouse_damage'",
    [damagedRow.positionId])).rowCount, 1)
  const { rows: [logged] } = await owner.query(`
    SELECT a.reason,a.detail,e.login FROM security_audit a JOIN employees e ON (e.org_id,e.id)=(a.org_id,a.actor_id)
    WHERE a.action='warehouse_damage' AND a.detail->>'positionId'=$1`, [damagedRow.positionId])
  assert.equal(logged.reason, note)
  assert.equal(logged.login, 'test-warehouse')
  assert.deepEqual(logged.detail, { positionId: damagedRow.positionId, handlingUnitId: damaged.id, locationId: shelf, quantity: '2' })
  const refreshed = expect(await stockSnapshot(), 200).positions
  const marked = refreshed.find((row: { handlingUnitId: string }) => row.handlingUnitId === damaged.id)
  assert.equal(marked.warehouseDamaged, true)
  assert.equal(marked.canMarkWarehouseDamage, false)
  assert.equal(marked.physicalQuantity, '2')
  assert.equal(marked.availableQuantity, '0')
  assert.equal(refreshed.find((row: { handlingUnitId: string }) => row.handlingUnitId === ids[0]).availableQuantity, '12.5')
  assert.deepEqual(expect(await options(warehouse), 200).packages,
    proposal.packages.filter((row: { handlingUnitId: string }) => row.handlingUnitId !== damaged.id))
  expect(await dispatch([ids[0], damaged.id], warehouse), 409, 'insufficient_quantity')
  assert.deepEqual(await state(), afterMark)

  const keys = [randomUUID(), randomUUID()]
  const race = await Promise.all(keys.map(key => dispatch(ids, warehouse, key)))
  assert.deepEqual(race.map(response => response.statusCode).sort(), [201, 409], race.map(response => response.body).join('\n'))
  const winner = race.findIndex(response => response.statusCode === 201)
  const receipt = expect(race[winner], 201)
  assert.equal(receipt.destinationWorkshopId, secondSite)
  assert.equal(receipt.destinationWorkshopCode, second.code)
  assert.equal(receipt.operationId, secondOperation)
  assert.deepEqual(receipt.transfers.map((row: { handlingUnitId: string }) => row.handlingUnitId), ids)
  assert.deepEqual(receipt.transfers.map((row: { quantity: string }) => row.quantity), ['12.5', '4'])
  assert.deepEqual(expect(await dispatch([...ids].reverse(), warehouse, keys[winner]), 201), receipt)
  expect(await dispatch([ids[0]], warehouse, keys[winner]), 409, 'idempotency_mismatch')
  expect(await dispatch(ids, warehouse), 409, 'insufficient_quantity')
  const { rows: ledger } = await owner.query(`
    SELECT t.id,t.destination_workshop_id,p.handling_unit_id,p.lot_id,p.location_id,
      p.physical_quantity::text,m.quantity::text,m.kind,e.original::jsonb AS original
    FROM transfers t
    JOIN stock_movements m ON (m.org_id,m.action_id,m.position_id)=(t.org_id,t.id,t.source_position_id)
    JOIN stock_positions p ON (p.org_id,p.id)=(m.org_id,m.position_id)
    JOIN physical_actions a ON (a.org_id,a.action_id)=(t.org_id,t.id)
    JOIN server_events e ON (e.org_id,e.event_id)=(a.org_id,a.event_id)
    WHERE t.org_id=$1 ORDER BY m.quantity`, [organizationId])
  assert.equal(ledger.length, 2)
  for (const [index, row] of ledger.entries()) {
    assert.equal(row.id, receipt.transfers[index].transferId)
    assert.equal(row.destination_workshop_id, secondSite)
    assert.equal(row.handling_unit_id, ids[index])
    assert.equal(row.lot_id, lot)
    assert.equal(row.location_id, shelf)
    assert.equal(row.physical_quantity, '0')
    assert.equal(row.quantity, '-' + optionsFixture[index].physical)
    assert.equal(row.kind, 'warehouse_dispatch')
    assert.equal(row.original.payload.destinationWorkshopId, secondSite)
    assert.equal(row.original.payload.destinationId, undefined)
  }
  assert.deepEqual(expect(await options(warehouse), 200), { packages: [] })
  const afterDispatch = await state()
  assert.equal(afterDispatch.positions.length, stocked.positions.length)
  assert.equal(afterDispatch.movements.length, stocked.movements.length + 2)
  assert.deepEqual(afterDispatch.requests, stocked.requests)
  assert.deepEqual(afterDispatch.reservations, stocked.reservations)
  const warehouseSnapshot = expect(await request('GET', '/inventory/snapshot', warehouse), 200)
  assert.ok(warehouseSnapshot.movements.every((row: { kind: string }) => row.kind === 'inventory_inbound'))

  const colleaguePassword = 'Synthetic-Colleague-Warehouse'
  await owner.query(`
    INSERT INTO employees (org_id,id,login,name,role,password_hash,must_change_password)
    VALUES ($1,$2,'warehouse-colleague','Другой кладовщик','warehouse',$3,false)`,
  [organizationId, randomUUID(), await hashPassword(colleaguePassword)])
  const colleague = await login(organizationId, 'warehouse-colleague', colleaguePassword)
  const renewed = await login(organizationId, 'test-warehouse', 'Synthetic-Role-warehouse-Changed')
  const beforeReceipts = await state()
  const recovered = await request('GET', path, renewed)
  assert.equal(recovered.headers['cache-control'], 'no-store')
  assert.deepEqual(expect(recovered, 200), { receipts: [receipt] })
  assert.deepEqual(expect(await request('GET', path, colleague), 200), { receipts: [] })
  const staleScreen = { ...renewed, 'x-csrf-token': colleague['x-csrf-token'] }
  expect(await request('GET', path, staleScreen), 403, 'permission_denied')
  expect(await request('GET', path, { cookie: renewed.cookie }), 403, 'permission_denied')
  expect(await request('GET', path, foreignWarehouse), 404, 'not_found')
  expect(await request('GET', path, qa), 403, 'permission_denied')
  expect(await request('GET', path), 401, 'authentication_required')
  assert.deepEqual(await state(), beforeReceipts)
  expect(await request('POST', '/auth/logout', renewed), 204)
  const revoked = await state()
  expect(await request('GET', path, renewed), 401, 'authentication_required')
  assert.deepEqual(await state(), revoked)

  const recipientLocation = randomUUID()
  const alternativeLocation = randomUUID()
  await owner.query(`INSERT INTO locations (org_id,id,workshop_id,code)
    VALUES ($1,$2,$3,'Полка приёмки'),($1,$4,$3,'Другая полка')`,
  [organizationId, recipientLocation, secondSite, alternativeLocation])
  const operator = await loginRecipient(organizationId, 'operator', secondSite)
  const supervisor = await loginRecipient(organizationId, 'supervisor', secondSite)
  const otherWorkshop = await loginRecipient(organizationId, 'operator', firstSite)
  const foreign = await loginRecipient(otherOrg, 'supervisor')
  const queue = '/inventory/warehouse-transfers'
  const readQueue = async (access: Headers) => expect(await request('GET', queue, access), 200)
  const sendReceipt = (
    transfer: { transferId: string; dispatchEventId: string; operationId: string }, access: Headers,
    locationId = recipientLocation, key = randomUUID(),
  ) => request('POST', queue + '/' + transfer.transferId + '/receipts',
    { ...access, 'idempotency-key': key }, { operationId: transfer.operationId, dispatchEventId: transfer.dispatchEventId, locationId })
  const arriving = await readQueue(operator.access)
  assert.deepEqual(await readQueue(supervisor.access), { ...arriving, receiverId: supervisor.author, overdueReceipts: [] })
  assert.equal(arriving.transfers.length, 2)
  assert.ok(arriving.transfers.every((row: { receivedAt: unknown }) => row.receivedAt === null))
  assert.deepEqual((await readQueue(otherWorkshop.access)).transfers, [])
  assert.deepEqual((await readQueue(foreign.access)).transfers, [])
  expect(await request('GET', queue, warehouse), 403)
  const chosen = arriving.transfers.find((row: { quantity: string }) => row.quantity === '12.5')
  const unreceived = arriving.transfers.find((row: { quantity: string }) => row.quantity === '4')
  assert.ok(chosen && unreceived)
  expect(await sendReceipt(chosen, otherWorkshop.access), 404)
  expect(await sendReceipt(chosen, foreign.access), 404)
  expect(await sendReceipt(chosen, operator.access, room), 404)
  expect(await sendReceipt(chosen, warehouse), 403)
  const target = queue + '/' + unreceived.transferId + '/receipts'
  const { transferId, dispatchEventId, operationId } = unreceived
  assert.equal(unreceived.divisible, false)
  for (const [quantity, damagedQuantity] of [['0.5','0'], ['4','0.5'], ['5','0'], ['4','5']]) {
    const key = header(operator.access)
    const description = damagedQuantity === '0' ? '' : 'Повреждение'
    const deviceSignature = operator.sign(Buffer.from(['warehouse_transfer_receipt', key['idempotency-key'], operator.author,
      operator.device, dispatchEventId, transferId, operationId, recipientLocation, quantity, damagedQuantity, description].join('\0')))
    expect(await request('POST', target, key, { operationId, dispatchEventId, locationId: recipientLocation,
      quantity, damagedQuantity, damageDescription: description || undefined, deviceSignature }), 409, 'receipt_quantity_mismatch')
  }
  const receivedStock = async () => (await owner.query(`
    SELECT trim_scale(COALESCE(SUM(physical_quantity),0))::text AS quantity
    FROM stock_positions WHERE (org_id,location_id)=($1,$2)`, [organizationId, recipientLocation])).rows[0].quantity
  assert.equal(await receivedStock(), '0')

  // A quality hold recorded while the package is travelling follows the original package.
  await owner.query(`
    INSERT INTO quality_holds (org_id,position_id,reason)
    SELECT org_id,source_position_id,'isolated' FROM transfers WHERE id=$1`, [chosen.transferId])
  expect(await sendReceipt(chosen, operator.access, recipientLocation, chosen.transferId), 409, 'physical_action_mismatch')
  const firstKey = randomUUID()
  const appliedReceipt = expect(await sendReceipt(chosen, operator.access, recipientLocation, firstKey), 200)
  assert.equal(appliedReceipt.processingStatus, 'applied')
  assert.deepEqual(expect(await sendReceipt(chosen, operator.access, recipientLocation, firstKey), 200), appliedReceipt)
  expect(await sendReceipt(chosen, operator.access, alternativeLocation, firstKey), 409, 'idempotency_mismatch')
  expect(await sendReceipt(chosen, supervisor.access), 409, 'transfer_already_received')
  assert.equal(await receivedStock(), '12.5')
  const confirmed = (await readQueue(supervisor.access)).transfers
  assert.ok(confirmed.find((row: { transferId: string }) => row.transferId === unreceived.transferId).receivedAt === null)
  assert.ok(confirmed.find((row: { transferId: string }) => row.transferId === chosen.transferId).receivedAt)
  assert.equal(confirmed.find((row: { transferId: string }) => row.transferId === chosen.transferId).receivedBy, operator.author)
  const { rows: [credit] } = await owner.query(`
    SELECT m.quantity::text,m.kind,m.arrived_at,e.author_id,p.handling_unit_id,h.reason
    FROM warehouse_transfer_receipts r
    JOIN stock_movements m ON (m.org_id,m.action_id,m.position_id)=(r.org_id,r.action_id,r.position_id)
    JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
    JOIN server_events e ON (e.org_id,e.event_id)=(r.org_id,r.action_id)
    JOIN active_quality_holds h ON (h.org_id,h.position_id)=(p.org_id,p.id) AND h.reason='isolated'
    WHERE r.transfer_id=$1`, [chosen.transferId])
  assert.equal(credit.quantity, '12.5')
  assert.equal(credit.kind, 'warehouse_transfer_receipt')
  assert.equal(credit.author_id, operator.author)
  assert.equal(credit.handling_unit_id, ids[0])
  assert.equal(credit.reason, 'isolated')
  assert.equal(credit.arrived_at.toISOString(), confirmed.find((row: { transferId: string }) => row.transferId === chosen.transferId).receivedAt)
  assert.equal((await owner.query("SELECT count(*)::int AS count FROM stock_movements WHERE kind='warehouse_transfer_receipt'")).rows[0].count, 1)
  assert.deepEqual((await state()).requests, afterDispatch.requests)
  assert.deepEqual((await state()).reservations, afterDispatch.reservations)

  // Deliver the original confirmation first, then import its matching already-known dispatch identity.
  // The production dispatch endpoint generates IDs at confirmation; pin the later ID here to test network order.
  const early = { ...unreceived, transferId: randomUUID(), dispatchEventId: randomUUID() }
  const earlyKey = randomUUID()
  const earlyReceipt = expect(await sendReceipt(early, supervisor.access, recipientLocation, earlyKey), 202)
  assert.equal(earlyReceipt.processingStatus, 'waiting_dependency')
  assert.equal(await receivedStock(), '12.5')
  const [newUnit, newPosition] = Array.from({ length: 2 }, randomUUID)
  await owner.query("INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,'PICK-DELAYED','package')",
    [organizationId, newUnit, lot])
  await owner.query(`
    INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
    VALUES ($1,$2,$3,$4,$5,0)`, [organizationId, newPosition, lot, newUnit, shelf])
  const mismatch = randomUUID()
  const wrong = { ...early, transferId: randomUUID() }
  assert.equal(expect(await sendReceipt(wrong, supervisor.access, recipientLocation, mismatch), 202).processingStatus,
    'waiting_dependency')
  const secondDevice = await loginRecipient(organizationId, 'supervisor', undefined, supervisor.author)
  const neighbours = [operator.access, foreign.access, secondDevice.access]
  const statuses = async (access: Headers) => expect(await request('GET', '/sync/transfer-receipts', access), 200).receipts
  const originals = async () => (await owner.query(`
    SELECT event_id,author_id,device_id,original,original_hash FROM server_events
    WHERE event_id=ANY($1) ORDER BY event_id`, [[earlyKey, mismatch]])).rows
  const before = await originals()
  assert.equal(before.length, 2)
  for (const row of before) {
    assert.equal(row.author_id, supervisor.author)
    assert.equal(row.device_id, supervisor.device)
    assert.equal(JSON.parse(row.original).eventId, row.event_id)
    assert.deepEqual(row.original_hash, hashSecret(canonicalJson(JSON.parse(row.original))))
  }
  assert.deepEqual((await statuses(supervisor.access)).map((r: { revision: number }) => r.revision), [2, 2])
  const master = await loginRecipient(organizationId, 'supervisor', secondSite)
  const outsideMaster = await loginRecipient(organizationId, 'supervisor', firstSite)
  const revokedMaster = await loginRecipient(organizationId, 'supervisor', undefined, master.author)
  await owner.query("UPDATE devices SET status='revoked' WHERE id=$1", [revokedMaster.device])
  expect(await request('GET', queue, revokedMaster.access), 403)
  await assert.rejects(freshQueue(master.access, '0'), /RECEIPT_WARNING_SECONDS/)
  const pendingStock = await state()
  const warnings = async () => (await readQueue(master.access)).overdueReceipts
  const expectedWarnings = [{ workshopCode: unreceived.workshopCode, count: 2 }]
  assert.deepEqual((await freshQueue(master.access, '86400')).overdueReceipts, [])
  assert.equal((await freshQueue(master.access)).overdueReceipts, undefined)
  // Synchronize with the configured test boundary on the same clock as the projection.
  await owner.query(`SELECT pg_sleep(GREATEST(0, 1-extract(epoch FROM clock_timestamp()-max(received_at))))
    FROM server_events WHERE event_id=ANY($1)`, [[earlyKey, mismatch]])
  assert.deepEqual(await Promise.all([warnings(), warnings()]), [expectedWarnings, expectedWarnings])
  assert.deepEqual((await freshQueue(master.access, '1')).overdueReceipts, expectedWarnings)
  assert.deepEqual((await readQueue(outsideMaster.access)).overdueReceipts, [])
  assert.deepEqual((await readQueue(foreign.access)).overdueReceipts, [])
  assert.equal((await readQueue(operator.access)).overdueReceipts, undefined)
  expect(await request('GET', queue, chief), 403)
  assert.deepEqual(await statuses(master.access), [])
  assert.deepEqual(await originals(), before)
  assert.deepEqual(await state(), pendingStock)
  await verifyReceiptSignal(supervisor.access, neighbours, async () => {
    await transaction(owner, async tx => {
      const delayedOriginal = JSON.stringify({ type: 'warehouse_dispatch', eventId: early.dispatchEventId })
      await tx.query(`
        INSERT INTO server_events (org_id,event_id,author_id,kind,original,original_hash,scope_revision)
        VALUES ($1,$2,$3,'warehouse_dispatch',$4,$5,0)`,
      [organizationId, early.dispatchEventId, author.author_id, delayedOriginal, hashSecret(delayedOriginal)])
      await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [early.dispatchEventId])
      await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)',
        [organizationId, early.transferId, early.dispatchEventId, hashSecret(delayedOriginal)])
      await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,dispatched_at)
        VALUES ($1,$2,$3,$4,'warehouse_dispatch',-4,statement_timestamp())`,
      [organizationId, randomUUID(), newPosition, early.transferId])
      await tx.query(`INSERT INTO transfers (org_id,id,operation_id,source_position_id,destination_workshop_id,sent_quantity,dispatched_at)
        VALUES ($1,$2,$3,$4,$5,4,statement_timestamp())`, [organizationId, early.transferId, secondOperation, newPosition, secondSite])
      assert.deepEqual(await warnings(), expectedWarnings)
    })
  }, async () => {
    const [current, snapshot] = await Promise.all([statuses(supervisor.access), warnings()])
    // Each read has its own snapshot. The second commit can land between reads.
    assert.ok(snapshot.length <= 1 && (snapshot.length === 0 || [1, 2].includes(snapshot[0].count)))
    return current.filter((r: { revision: number }) => r.revision === 3).length === 2
  })
  if (process.env.C218_TEST_TLS_DIR) {
    assert.deepEqual(await warnings(), [])
    const path = '/sync/events/' + earlyKey
    const applied = expect(await request('GET', path, supervisor.access), 200)
    assert.equal(applied.processingStatus, 'applied')
    assert.equal(applied.revision, 3)
    const conflict = expect(await request('GET', '/sync/events/' + mismatch, supervisor.access), 200)
    assert.equal(conflict.processingStatus, 'conflict')
    assert.equal(conflict.reasonCode, 'transfer_mismatch')
    assert.equal(conflict.revision, 3)
    assert.deepEqual(await statuses(supervisor.access), [conflict, applied])
    for (const other of neighbours) {
      expect(await request('GET', path, other), 404)
      assert.deepEqual(await statuses(other), [])
    }
    expect(await request('GET', '/sync/transfer-receipts', warehouse), 403)
    assert.equal(await receivedStock(), '16.5')
    assert.deepEqual(await originals(), before)
    console.log('A5.13 WSS → HTTPS before replay: applied + transfer_mismatch, original hashes, isolated peers, 12.5 → 16.5')
  } else {
    // Injection has no onListen sweep. Drive the second terminal transition by replay.
    expect(await sendReceipt(wrong, supervisor.access, recipientLocation, mismatch), 409, 'transfer_mismatch')
    assert.deepEqual(await warnings(), [{ ...expectedWarnings[0], count: 1 }])
  }
  const resumed = expect(await sendReceipt(early, supervisor.access, recipientLocation, earlyKey), 200)
  assert.equal(resumed.processingStatus, 'applied')
  assert.equal(resumed.eventId, earlyReceipt.eventId)
  assert.deepEqual(await warnings(), [])
  assert.deepEqual(await originals(), before)
  console.log('A5.12: scoped master count, disabled/early/overdue, restart, applied and conflict cleared')
  assert.equal(await receivedStock(), '16.5')
  assert.equal((await owner.query(`SELECT count(*)::int AS count FROM stock_movements
    WHERE kind='warehouse_transfer_receipt' AND action_id=$1`, [earlyKey])).rows[0].count, 1)
  assert.equal((await readQueue(operator.access)).transfers.find((row: { transferId: string }) =>
    row.transferId === unreceived.transferId).receivedAt, null)
  const replacement = await loginRecipient(organizationId, 'operator', secondSite)
  const localQa = await loginRecipient(organizationId, 'qa', secondSite, undefined, productionRequest)
  const foreignQa = await loginRecipient(otherOrg, 'qa', undefined, undefined, productionRequest)
  const foreignOperator = await loginRecipient(otherOrg, 'operator', undefined, undefined, productionRequest)
  const stockkeeper = await loginRecipient(organizationId, 'warehouse', secondSite, undefined, productionRequest)
  const outsideQa = await loginRecipient(organizationId, 'qa', firstSite, undefined, productionRequest)
  await verifyCriticalStart({ localQa, signDamage: operator.sign, operatorDevice: operator.device,
    verifyAssignments: (operation, change) => verifyAssignments(operator.access, replacement.access,
      [otherWorkshop.access, foreign.access, supervisor.access], operation, change),
    verifyQuality: (position, before, after, change) =>
      verifyQuality(localQa.access, [outsideQa.access, foreignQa.access, operator.access, supervisor.access], position, before, after, change),
    receiveRaw: (itemId, locationId) => receiveRaw(stockkeeper, itemId, locationId),
    readers: { foreignOperator: foreignOperator.access, localQa: localQa.access, foreignQa: foreignQa.access, master: supervisor.access, outsideMaster: outsideMaster.access,
    foreignChief, teammate: replacement.access, tech, qa, warehouse },
    owner, org: organizationId, workshop: secondSite, author: author.author_id,
    delivery: {
      itemId: materialId, lotId: lot, existingUnit: newUnit, incomingUnit: ids[1], transferId: unreceived.transferId,
      receive: async () => {
        const accepted = expect(await sendReceipt(unreceived, operator.access), 200)
        assert.equal(accepted.processingStatus, 'applied')
        assert.equal(await receivedStock(), '20.5')
        return accepted.eventId
      },
    },
    receiver: operator.author, replacement: replacement.author, operator: operator.access, otherOperator: otherWorkshop.access, chief, request: productionRequest })

  await verifyCanister()
  await verifySignals(outsideMaster, [operator.access, foreign.access])

  async function verifyCanister() {
    const org = organizationId
    const [itemId, lotId, handlingUnitId] = Array.from({ length: 3 }, randomUUID)
    const batch = await transaction(owner, async tx => {
      await tx.query(`INSERT INTO items (id,org_id,sku,name,kind,unit,created_by)
        VALUES ($1,$2,'IPA-20','Учебный IPA','raw','л',$3)`, [itemId, org, author.author_id])
      const mix = await seedIssuedMix(tx, org, author.author_id, secondSite, [{ itemId, quantityPerBatch: '1.5' }], '8')
      await tx.query(`INSERT INTO operation_assignments (org_id,order_id,order_version_id,operation_id,employee_id,author_id,reason,revision)
        VALUES ($1,$2,$3,$4,$5,$6,'T06',1)`, [org, mix.order, mix.version, mix.operation, operator.author, author.author_id])
      await tx.query(`INSERT INTO employee_workshops SELECT e.org_id,e.id,l.workshop_id FROM employees e
        JOIN locations l ON l.org_id=e.org_id WHERE (e.org_id,e.login,l.id)=($1,'test-warehouse',$2)`, [org, shelf])
      return mix
    })
    const { operation: operationId, version: versionId } = batch
    const post = (path: string, access: Headers, body: object) =>
      productionRequest('POST', path, header(access), body)
    expect(await post('/production-orders/' + batch.order + '/material-request', supervisor.access, { baseVersionId: versionId }), 201)
    expect(await post('/inventory/receipts', warehouse, {
      itemId, locationId: shelf, lotId, positionId: randomUUID(), lotNumber: 'IPA-20', supplier: 'Test', quantity: '20',
      packaging: [{ handlingUnitId, code: 'IPA-20', kind: 'Канистра', quantity: '20' }],
    }), 200)
    const dispatch = '/inventory/material-requests/' + operationId + '/dispatches'
    const { transfers: [sent] } = expect(await post(dispatch, warehouse, { handlingUnitIds: [handlingUnitId] }), 201)
    const current = async () => (await readQueue(operator.access)).transfers
      .find((t: { transferId: string }) => t.transferId === sent.transferId)
    const pending = await current()
    assert.deepEqual([pending.quantity, pending.unit, pending.availableQuantity], ['20', 'л', null])
    const receipt = expect(await sendReceipt(pending, operator.access), 200)
    const key = header(operator.access)
    const root = '/operations/' + operationId
    const grant = expect(await productionRequest('POST', root + '/critical-start', key,
      { versionId, requestedQuantity: '8', unit: 'kg' }), 200)
    const start = expect(await post(root + '/critical-start/confirm', operator.access, { versionId,
      startAuthorizationId: grant.startAuthorizationId, confirmationToken: grant.confirmationToken,
      startRequestId: key['idempotency-key'] }), 200)
    const reserved = await current()
    assert.deepEqual([reserved.physicalQuantity, reserved.reservedQuantity, reserved.availableQuantity], ['20', '12', '8'])
    const path = root + '/mixing-inputs'
    const draw = { versionId, positionId: reserved.positionId, lotId, handlingUnitId, physicalActionId: randomUUID(),
      reservationId: grant.reservationIds[0], unit: 'л', quantity: '12', remainingObserved: '8', lossObserved: '0', occurredAt: start.startedAt }
    const consume = () => post(path + '/consume', operator.access, draw)
    const results = await Promise.all([consume(), consume()])
    const applied = expect(results[0], 201)
    assert.deepEqual(expect(results[1], 201), applied)
    const before = await current()
    const body = { consumptionEventId: applied.eventId, versionId, handlingUnitId,
      unit: 'л', actualRemaining: '8', remeasured: false, occurredAt: start.startedAt }
    const headers = header(operator.access)
    const save = (lose = false) => productionRequest('POST', path + '/confirm-remaining', headers, body, lose)
    if (process.env.C218_TEST_TLS_DIR) await assert.rejects(save(true), /Receipt lost after commit/)
    const fact = expect(await save(), 201)
    assert.deepEqual(expect(await save(), 201), fact)
    const room = await current()
    assert.deepEqual(room, before)
    assert.deepEqual([room.receiptId, room.positionId, room.physicalQuantity, room.reservedQuantity, room.availableQuantity],
      [receipt.eventId, draw.positionId, '8', '0', '8'])
    expect(await post(dispatch, warehouse, { handlingUnitIds: [handlingUnitId] }), 409)
    await owner.query("INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,'isolation')", [org, draw.positionId])
    assert.deepEqual(await current(), { ...room, availableQuantity: '0' })
    assert.deepEqual(expect(await save(), 201), fact)
    const ledger = await owner.query(`SELECT m.kind,m.quantity::text FROM stock_movements m JOIN stock_positions p
      ON (p.org_id,p.id)=(m.org_id,m.position_id) WHERE (p.org_id,p.lot_id,p.handling_unit_id)=($1,$2,$3) ORDER BY m.kind`,
    [org, lotId, handlingUnitId])
    assert.deepEqual(ledger.rows, [{ kind: 'consumption', quantity: '-12' }, { kind: 'inventory_inbound', quantity: '20' },
      { kind: 'warehouse_dispatch', quantity: '-20' }, { kind: 'warehouse_transfer_receipt', quantity: '20' }])
    const originals = await owner.query(`SELECT kind,original,original_hash FROM server_events
      WHERE org_id=$1 AND event_id=ANY($2) AND author_id=$3 AND device_id=$4`, [org, [applied.eventId, fact.eventId], operator.author, operator.device])
    assert.equal(originals.rowCount, 2)
    for (const row of originals.rows) assert.deepEqual(row.original_hash, hashSecret(row.original))
    console.log('T06 IPA: 20 L received, 12 L consumed once, 8 L confirmed in room, no automatic transfer.')
  }
}

async function seedPackageOptions(owner: Pool, { org, action, lot, expiredLot, shelf, room }: {
  org: string; action: string; lot: string; expiredLot: string; shelf: string; room: string;
}) {
  const eligible = [
    { id: randomUUID(), code: 'PICK-12', physical: '12.5' },
    { id: randomUUID(), code: 'PICK-4', physical: '4' },
    { id: randomUUID(), code: 'PICK-DAMAGE', physical: '2' },
  ]
  const cases = [
    ...eligible.map(row => ({ ...row, inbound: row.physical, location: shelf, lot, restricted: '', reserved: false })),
    { id: randomUUID(), code: 'PICK-ROOM', physical: '20', inbound: '20', location: room, lot, restricted: '', reserved: false },
    { id: randomUUID(), code: 'PICK-PARTIAL', physical: '6', inbound: '20', location: shelf, lot, restricted: '', reserved: false },
    { id: randomUUID(), code: 'PICK-EXPIRED', physical: '20', inbound: '20', location: shelf, lot: expiredLot, restricted: '', reserved: false },
    { id: randomUUID(), code: 'PICK-HOLD', physical: '20', inbound: '20', location: shelf, lot, restricted: 'isolated', reserved: false },
    { id: randomUUID(), code: 'PICK-RESERVED', physical: '20', inbound: '20', location: shelf, lot, restricted: '', reserved: true },
  ]
  for (const row of cases) {
    const position = randomUUID()
    await owner.query(`INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,$4,$5)`,
      [org, row.id, row.lot, row.code, row.code === 'PICK-4' ? 'Рулон' : 'package'])
    await owner.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
      VALUES ($1,$2,$3,$4,$5,$6)`, [org, position, row.lot, row.id, row.location, row.physical])
    await owner.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,supplier,arrived_at)
      VALUES ($1,$2,$3,$4,'inventory_inbound',$5,'Test',statement_timestamp())`, [org, randomUUID(), position, action, row.inbound])
    if (row.restricted) await owner.query('INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,$3)',
      [org, position, row.restricted])
    if (row.reserved) await owner.query('INSERT INTO reservations (org_id,id,position_id,quantity,remaining) VALUES ($1,$2,$3,1,1)',
      [org, randomUUID(), position])
  }
  return eligible
}

const header = (session: Headers) => ({ ...session, 'idempotency-key': randomUUID() })

export async function verifyOpeningClosed(send: ReturnType<typeof scenarioRequests>, warehouse: Headers,
  whMobile: Headers, itemId: string, location: string) {
  const opening = { actNumber: 'EXISTING', rows: [{ rowNumber: 1, itemId, unit: 'шт.', locationId: location,
    manufacturer: 'TEST', lotNumber: 'T', manufacturedOn: '2025-01-01', originalExpiresAt: '2099-01-01T00:00:00Z',
    quality: 'blocked', packaging: [{ code: 'T', kind: 'Box', quantity: '1' }] }] }
  expect(await send('POST', '/inventory/opening', header(whMobile), opening), 403)
  expect(await send('POST', '/inventory/opening', header(warehouse), opening), 409, 'opening_closed')
}

export async function verifyOpening(owner: Pool, db: Pool,
  send: ReturnType<typeof scenarioRequests>, deviceAuth: ReturnType<typeof scenarioRequests>,
  raceAndReplay: Awaited<ReturnType<typeof openWarehouseScenarioApp>>['raceAndReplay'],
  login: (org: string, name: string, secret: string) => Promise<Headers>, foreign: Headers, foreignQa: Headers, foreignWarehouse: Headers) {
  const [org, store, keeper, boss, itemId, locationId] = Array.from({ length: 6 }, () => randomUUID())
  const password = 'Synthetic-Inventory-Only'
  await owner.query("INSERT INTO organizations VALUES ($1,'Opening TEST')", [org])
  await owner.query("INSERT INTO workshops VALUES ($1,$2,'склад')", [store, org])
  await owner.query(`INSERT INTO employees (id,org_id,login,name,role,password_hash,must_change_password)
    VALUES ($1,$3,'keeper','Keeper','warehouse',$4,false), ($2,$3,'boss','Chief','chief',$4,false)`,
  [keeper, boss, org, await hashPassword(password)])
  await owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [org, keeper, store])
  await owner.query("INSERT INTO locations VALUES ($1,$2,$3,'Shelf')", [org, locationId, store])
  await owner.query("INSERT INTO items (org_id,id,sku,name,kind,unit,created_by) VALUES ($1,$2,'T','Test','raw','g',$3)",
    [org, itemId, keeper])
  const warehouse = await login(org, 'keeper', password)
  const chief = await login(org, 'boss', password)
  const path = '/inventory/opening'
  const pack = { code: 'Й-1', kind: 'Box', quantity: '300' }
  const row = { rowNumber: 1, itemId, locationId, lotNumber: 'A', manufacturer: 'ТЕСТОВЫЙ', unit: 'g',
    manufacturedOn: '2025-01-01', originalExpiresAt: '2099-01-01T00:00:00Z', quality: 'unverified',
    packaging: [pack, { ...pack, code: 'BOX-1' }] }
  const second = { ...row, rowNumber: 2, lotNumber: 'B', quality: 'blocked', packaging: [{ ...pack, code: 'BOX-2', quantity: '2.25' }] }
  const expired = { ...row, rowNumber: 3, lotNumber: 'C', originalExpiresAt: '2025-03-01T00:00:00Z',
    packaging: [{ ...pack, code: 'BOX-3', quantity: '2.25' }] }
  const act = { actNumber: 'TEST-1', rows: [row, second, expired] }
  const stage = (body: object, headers = header(warehouse)) => send('POST', path, headers, body)
  expect(await stage(act, header(chief)), 403)
  expect(await send('GET', path, warehouse), 403)
  for (const change of [{ quality: 'eligible' }, { supplier: 'Fake' }, { rowNumber: 0 }, { manufacturer: ' ' },
    ...['0', '-1', 'NaN', '1e3'].map(quantity => ({ packaging: [{ ...pack, quantity }] }))]) {
    expect(await stage({ ...act, rows: [{ ...row, ...change }] }), 400)
  }
  for (const change of [{ itemId: randomUUID() }, { unit: 'kg' }, { locationId: randomUUID() }]) {
    expect(await stage({ ...act, rows: [{ ...row, ...change }] }), 403)
  }
  for (const change of [{ rowNumber: 1 }, { lotNumber: 'a' }, { packaging: [pack] }]) {
    expect(await stage({ ...act, rows: [row, { ...second, ...change }] }), 409)
  }
  const keys = [header(warehouse), header(warehouse)]
  const results = await Promise.all(keys.map(key => stage(act, key)))
  const winner = results.findIndex(r => r.statusCode === 201)
  assert.ok(winner >= 0, results.map(r => r.body).join())
  const { stageId } = expect(results[winner], 201)
  expect(results[1 - winner], 409)
  assert.deepEqual(expect(await stage(act, keys[winner]), 201), { stageId })
  expect(await stage({ ...act, rows: [second] }, keys[winner]), 409, 'idempotency_mismatch')
  expect(await stage({ ...act, actNumber: 'TEST-2' }), 409)
  assert.deepEqual(expect(await send('GET', path, chief), 200), { stageId, authorId: keeper, act, confirmationId: null })
  expect(await send('GET', path, foreign), 404)
  const stock = async () => expect(await send('GET', '/inventory', chief), 200)
  assert.deepEqual(await stock(), [])
  assert.equal((await db.query('SELECT * FROM stock_movements WHERE org_id=$1', [org])).rowCount, 0)
  const confirm = (headers: Record<string, string>, id = stageId) => send('POST', path + '/confirm', headers, { stageId: id })
  expect(await confirm(header(warehouse)), 403)
  expect(await confirm(header(foreign)), 409)
  expect(await confirm(header(chief), randomUUID()), 409)
  await owner.query('DELETE FROM employee_workshops WHERE employee_id=$1', [keeper])
  expect(await confirm(header(chief)), 403)
  await owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [org, keeper, store])
  const approvals = [header(chief), header(chief)]
  const posted = await Promise.all(approvals.map(key => confirm(key)))
  const index = posted.findIndex(r => r.statusCode === 201)
  assert.ok(index >= 0, posted.map(r => r.body).join())
  const receipt = expect(posted[index], 201)
  expect(posted[1 - index], 409)
  assert.deepEqual(expect(await confirm(approvals[index]), 201), receipt)
  expect(await confirm(approvals[index], randomUUID()), 409, 'idempotency_mismatch')
  assert.equal(expect(await send('GET', path, chief), 200).confirmationId, receipt.confirmationId)
  const positions = await stock()
  assert.equal(positions.length, 4)
  for (const p of positions) {
    assert.equal(p.availableQuantity, '0')
    assert.equal(p.physicalQuantity, p.lotNumber === 'A' ? pack.quantity : '2.25')
    assert.equal(p.qualityReason, p.lotNumber === 'A' ? 'opening_unverified' : p.lotNumber === 'B' ? 'opening_blocked' : 'expired')
  }
  const inbound = { itemId, locationId, lotId: randomUUID(), positionId: randomUUID(), lotNumber: 'Delayed',
    supplier: 'Test', quantity: pack.quantity, arrivedAt: '2025-01-01T00:00:00Z',
    packaging: [{ ...pack, code: 'Later', handlingUnitId: randomUUID() }] }
  expect(await send('POST', '/inventory/receipts', header(warehouse), inbound), 409)
  expect(await send('POST', '/inventory/receipts', header(warehouse),
    { ...inbound, arrivedAt: undefined, manufacturer: row.manufacturer.normalize('NFD'), lotNumber: row.lotNumber,
      manufacturedOn: row.manufacturedOn, originalExpiresAt: row.originalExpiresAt }), 409)
  expect(await send('POST', '/inventory/receipts', header(warehouse), { ...inbound, arrivedAt: undefined,
    packaging: [{ ...inbound.packaging[0], code: pack.code.normalize('NFD') }] }), 409)
  const facts = await db.query(`SELECT r.row_number FROM opening_rows r JOIN stock_positions p USING (org_id,lot_id)
    JOIN stock_movements m ON (m.org_id,m.position_id)=(p.org_id,p.id)
    JOIN physical_actions a ON (a.org_id,a.action_id)=(m.org_id,m.action_id)
    JOIN server_events e ON (e.org_id,e.event_id)=(a.org_id,a.event_id)
    WHERE r.org_id=$1 AND r.stage_id=$2 AND r.act_number='TEST-1' AND e.author_id=$3 AND e.event_id=$4
      AND m.kind='opening_inventory' AND m.quantity=p.physical_quantity AND m.supplier IS NULL AND m.arrived_at IS NULL
    ORDER BY r.row_number`, [org, stageId, boss, receipt.confirmationId])
  assert.deepEqual(facts.rows, [{ row_number: 1 }, { row_number: 1 }, { row_number: 2 }, { row_number: 3 }])
  assert.equal((await db.query('SELECT * FROM stock_movements WHERE org_id=$1', [org])).rowCount, 4)
  assert.equal((await owner.query(`SELECT 1 FROM security_audit a JOIN server_events e
    ON e.org_id=a.org_id AND e.event_id::text=a.detail->>'eventId' AND e.author_id=a.actor_id AND e.kind=a.action
    WHERE a.org_id=$1 AND a.action IN ('opening_staged','opening_inventory')`, [org])).rowCount, 2)
  const qaId = randomUUID()
  await owner.query(`INSERT INTO employees (id,org_id,login,name,role,password_hash,must_change_password)
    VALUES ($1,$2,'qa','Inspector','qa',$3,false)`, [qaId, org, await hashPassword(password)])
  const qa = await login(org, 'qa', password)
  const quality = path + '/quality'
  const lot = (number: string) => positions.find((p: { lotNumber: string }) => p.lotNumber === number)
  const lotId = lot('A').lotId
  const get = (session: Headers) => send('GET', quality + '/' + lotId, session)
  expect(await get(qa), 404)
  await owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [org, qaId, store])
  const ref = expect(await get(qa), 200)
  assert.deepEqual(ref, { stageId, actNumber: act.actNumber, rowNumber: 1, lotId })
  const protocol = { ...ref, number: 'ОТК-001/Й', inspectedOn: '2025-02-01', validity: 'valid', conclusion: 'positive' }
  const decide = (change = {}, headers: Headers = header(qa)) => send('POST', quality, headers, { ...protocol, ...change })
  for (const role of [chief, warehouse]) expect(await decide({}, header(role)), 403)
  expect(await decide({}, header(foreignQa)), 404)
  expect(await decide({}, { ...header(qa), 'x-csrf-token': 'stale' }), 403)
  for (const change of [{ number: undefined }, { number: ' ' }, { inspectedOn: undefined }, { inspectedOn: '2025-02-29' },
    { conclusion: undefined }, { conclusion: 'negative' }, { validity: undefined }, { validity: 'expired' },
    { validity: 'unknown' }, { authorId: boss }]) expect(await decide(change), 400)
  for (const change of [{ stageId: randomUUID() }, { rowNumber: 2 }, { actNumber: 'OTHER' },
    { inspectedOn: '2024-12-31' }, { inspectedOn: '2098-01-01' }, { rowNumber: 3, lotId: lot('C').lotId }]) {
    expect(await decide(change), 409)
  }
  expect(await decide({ rowNumber: 2, lotId: lot('B').lotId }), 404)
  for (const reason of ['opening_unverified', 'isolation', 'opening_blocked']) {
    const { rows: [hold] } = await owner.query('INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,$3) RETURNING id',
      [org, lot('A').positionId, reason])
    expect(await decide(), 409)
    await owner.query('DELETE FROM quality_holds WHERE id=$1', [hold.id])
  }
  assert.ok((await stock()).every((p: { availableQuantity: string }) => p.availableQuantity === '0'))
  await owner.query("ALTER TABLE security_audit ADD CONSTRAINT fail_opening CHECK (action <> 'opening_quality_decided')")
  try { expect(await decide(), 503, 'storage_unavailable') }
  finally { await owner.query('ALTER TABLE security_audit DROP CONSTRAINT fail_opening') }
  assert.equal((await db.query("SELECT FROM server_events WHERE org_id=$1 AND kind='opening_quality_decided'", [org])).rowCount, 0)
  const attempts = [header(qa), header(qa)]
  const decisions = await Promise.all(attempts.map(headers => decide({}, headers)))
  const accepted = decisions.findIndex(r => r.statusCode === 201)
  assert.ok(accepted >= 0, decisions.map(r => r.body).join())
  const ack = expect(decisions[accepted], 201)
  expect(decisions[1 - accepted], 409)
  assert.deepEqual(expect(await decide({}, attempts[accepted]), 201), ack)
  expect(await decide({ number: 'OTHER' }, attempts[accepted]), 409, 'idempotency_mismatch')
  expect(await decide({ number: 'OTHER' }), 409)
  const holds = await db.query(`SELECT h.id FROM quality_holds h JOIN stock_positions p ON (p.org_id,p.id)=(h.org_id,h.position_id)
    WHERE p.org_id=$1 AND p.lot_id=$2 ORDER BY h.id`, [org, lotId])
  assert.equal(holds.rowCount, 2)
  const original = canonicalJson({ type: 'opening_quality_decided', eventId: ack.decisionId, authorId: qaId,
    payload: { ...protocol, holdIds: holds.rows.map(h => h.id) } })
  assert.deepEqual((await db.query(`SELECT original,original_hash FROM server_events WHERE org_id=$1
    AND kind='opening_quality_decided'`, [org])).rows, [{ original, original_hash: hashSecret(original) }])
  await assert.rejects(db.query('UPDATE server_events SET original=$1 WHERE event_id=$2', ['{}', ack.decisionId]), { code: '42501' })
  for (const p of await stock()) assert.equal(p.availableQuantity, p.lotNumber === 'A' ? pack.quantity : '0')
  assert.equal((await db.query('SELECT FROM transferable_quality_holds WHERE org_id=$1', [org])).rowCount, 2)
  assert.equal((await db.query('SELECT FROM stock_movements WHERE org_id=$1', [org])).rowCount, 4)
  assert.equal((await db.query('SELECT FROM physical_actions WHERE org_id=$1', [org])).rowCount, 1)
  const workshop = randomUUID()
  const room = randomUUID()
  await owner.query("INSERT INTO workshops VALUES ($1,$2,'Mix')", [workshop, org])
  await owner.query("INSERT INTO locations VALUES ($1,$2,$3,'Room')", [org, room, workshop])
  const master = await deviceLogin(owner, deviceAuth, org, 'supervisor', workshop)
  const { operation, version, order } = await transaction(owner, tx =>
    seedIssuedMix(tx, org, boss, workshop, [{ itemId, quantityPerBatch: '1' }], '8'))
  const demand = expect(await send('POST', '/production-orders/' + order + '/material-request',
    header(master.access), { baseVersionId: version }), 201)
  assert.equal(demand.operationId, operation)
  const root = '/inventory/material-requests/' + operation
  const options = async () => expect(await send('GET', root + '/package-options', warehouse), 200).packages
  const selected = await options()
  assert.deepEqual(selected.map((p: { packageCode: string }) => p.packageCode).sort(), ['BOX-1', 'Й-1'])
  const body = { handlingUnitIds: selected.map((p: { handlingUnitId: string }) => p.handlingUnitId) }
  const dispatch = root + '/dispatches'
  const issue = (actor = warehouse) => send('POST', dispatch, header(actor), body)
  for (const number of ['B', 'C']) {
    expect(await send('POST', dispatch, header(warehouse), { handlingUnitIds: [lot(number).handlingUnitId] }), 409)
  }
  expect(await issue(qa), 403)
  expect(await issue(foreignWarehouse), 404)
  await owner.query('DELETE FROM employee_workshops WHERE employee_id=$1', [keeper])
  assert.deepEqual(await options(), [])
  expect(await issue(), 409)
  await owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [org, keeper, store])

  // Simulate missing evidence even though the canonical projection sees no active hold.
  const missing = holds.rows[0].id
  const { rows: [removed] } = await owner.query('DELETE FROM quality_holds WHERE id=$1 RETURNING position_id', [missing])
  assert.equal((await options()).length, 1)
  expect(await issue(), 409)
  await owner.query("INSERT INTO quality_holds (id,org_id,position_id,reason) VALUES ($1,$2,$3,'opening_unverified')",
    [missing, org, removed.position_id])
  const position = lot('A').positionId
  await owner.query("UPDATE handling_units SET code='Wrong' WHERE id=$1", [lot('A').handlingUnitId])
  assert.equal((await options()).length, 1)
  expect(await issue(), 409)
  await owner.query("UPDATE handling_units SET code=$2 WHERE id=$1", [lot('A').handlingUnitId, lot('A').packageCode])

  const { rows: [extra] } = await owner.query("INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,'opening_unverified') RETURNING id", [org, position])
  assert.deepEqual(expect(await decide({}, attempts[accepted]), 201), ack)
  assert.equal((await stock()).find((p: { positionId: string }) => p.positionId === position).availableQuantity, '0')
  assert.equal((await options()).length, 1)
  expect(await issue(), 409, 'insufficient_quantity')
  assert.equal((await db.query('SELECT FROM stock_movements WHERE org_id=$1', [org])).rowCount, 4)
  await owner.query('DELETE FROM quality_holds WHERE id=$1', [extra.id])

  const evidence = async () => (await db.query(`SELECT event_id,author_id,original,original_hash FROM server_events
    WHERE org_id=$1 AND kind LIKE 'opening_%' ORDER BY event_id`, [org])).rows
  const before = await evidence()
  // The picker already has both IDs. Break one link at a time behind the live API.
  const ledger = async () => (await db.query(`SELECT
    (SELECT jsonb_agg(p ORDER BY id) FROM stock_positions p WHERE org_id=$1) AS positions,
    (SELECT jsonb_agg(m ORDER BY id) FROM stock_movements m WHERE org_id=$1) AS movements,
    (SELECT count(*) FROM transfers WHERE org_id=$1) AS transfers`, [org])).rows
  const intactStock = await ledger()
  assert.deepEqual(before.map(e => e.event_id).sort(), [stageId, receipt.confirmationId, ack.decisionId].sort())
  for (const event of before) {
    const damaged = event.event_id === stageId
    await owner.query('UPDATE server_events SET original=$2,author_id=$3 WHERE event_id=$1',
      [event.event_id, damaged ? event.original + ' ' : event.original, damaged ? event.author_id : master.author])
    try {
      assert.deepEqual(await options(), [])
      expect(await issue(), 409, 'insufficient_quantity')
      assert.deepEqual(await ledger(), intactStock)
    } finally {
      await owner.query('UPDATE server_events SET original=$2,author_id=$3 WHERE event_id=$1',
        [event.event_id, event.original, event.author_id])
    }
    assert.deepEqual(await options(), selected)
    assert.deepEqual(await evidence(), before)
  }
  const { ack: result } = await raceAndReplay(dispatch, [warehouse, warehouse], body, 201)
  assert.deepEqual(result.transfers.map((t: { handlingUnitId: string }) => t.handlingUnitId).sort(),
    [...body.handlingUnitIds].sort())
  assert.deepEqual(await options(), [])
  const queue = '/inventory/warehouse-transfers'
  const { transfers } = expect(await send('GET', queue, master.access), 200)
  assert.equal(transfers.length, 2)
  await owner.query("INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,'isolation')", [org, position])
  const operator = await deviceLogin(owner, deviceAuth, org, 'operator', workshop)
  const balances = async () => (await db.query(`
    SELECT t.id, trim_scale(p.physical_quantity)::text AS source,
      trim_scale(dst.physical_quantity)::text AS room, r.action_id, e.author_id
    FROM transfers t JOIN stock_positions p ON (p.org_id,p.id)=(t.org_id,t.source_position_id)
    JOIN material_requests mr ON (mr.org_id,mr.operation_id)=(t.org_id,t.operation_id)
    LEFT JOIN stock_positions dst ON (dst.org_id,dst.handling_unit_id,dst.location_id)=(p.org_id,p.handling_unit_id,$4)
    LEFT JOIN warehouse_transfer_receipts r ON (r.org_id,r.transfer_id,r.position_id)=(t.org_id,t.id,dst.id)
    LEFT JOIN server_events e ON (e.org_id,e.event_id)=(r.org_id,r.action_id)
    WHERE (t.org_id,mr.order_id,mr.order_version_id)=($1,$2,$3) ORDER BY t.id`, [org, order, version, room])).rows
  const expected = transfers.map(({ transferId }: { transferId: string }) => ({
    id: transferId, source: '0', room: null, action_id: null, author_id: null,
  })).sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id))
  assert.deepEqual(await balances(), expected)
  for (const { transferId, dispatchEventId, packageCode } of transfers) {
    const url = queue + '/' + transferId + '/receipts'
    const input = { operationId: operation, dispatchEventId, locationId: room }
    // A generic C0 receipt must never be silently credited as a whole package.
    for (const extra of [{ quantity: '2' }, { damagedQuantity: '0.25' }]) {
      expect(await send('POST', url, header(master.access), { ...input, ...extra }), 400)
    }
    assert.deepEqual(await balances(), expected)
    const held = packageCode === lot('A').packageCode
    const measured = held ? { quantity: '298', damagedQuantity: '0' }
      : { quantity: '300', damagedQuantity: '5', damageDescription: 'Разрыв' }
    const proof = (id: string, index: number, values = measured) => {
      const actor = [master, operator][index]
      return actor.sign(Buffer.from(['warehouse_transfer_receipt', id, actor.author, actor.device, dispatchEventId,
        transferId, operation, room, values.quantity, values.damagedQuantity, values.damageDescription ?? ''].join('\0')))
    }
    const body = { ...input, ...measured }
    const invalid = header(master.access)
    expect(await send('POST', url, invalid, { ...body, deviceSignature: proof(randomUUID(), 0) }), 403)
    const { winner, key, ack } = await raceAndReplay(url, [master.access, operator.access], body, 200, 'transfer_already_received', proof)
    const changed = { ...measured, quantity: '297' }
    expect(await send('POST', url, key, { ...input, ...changed, deviceSignature: proof(ack.eventId, winner, changed) }), 409, 'idempotency_mismatch')
    const result = expect(await send('GET', queue, master.access), 200).transfers.find((t: { transferId: string }) => t.transferId === transferId)
    assert.deepEqual([result.receiptId, result.receivedQuantity, result.unresolvedQuantity, result.damagedQuantity],
      [ack.eventId, measured.quantity, held ? '2' : '0', measured.damagedQuantity])
    const placed = (await stock()).find((p: { locationId: string; packageCode: string }) => p.locationId === room && p.packageCode === packageCode)
    assert.deepEqual([placed.physicalQuantity, placed.isolatedQuantity, placed.availableQuantity],
      [measured.quantity, measured.damagedQuantity, held ? '0' : '295'])
    assert.deepEqual(placed.roomReceipts, [{ transferId, receiptId: ack.eventId, receivedQuantity: measured.quantity }])
    assert.deepEqual([result.reservedQuantity, result.availableQuantity], ['0', placed.availableQuantity])
    assert.equal(ack.processingStatus, 'applied')
    assert.equal(ack.eventId, key['idempotency-key'])
    Object.assign(expected.find((row: { id: string }) => row.id === transferId), {
      room: measured.quantity, action_id: ack.eventId, author_id: [master, operator][winner].author,
    })
    assert.deepEqual(await balances(), expected)
    assert.deepEqual(await options(), [])
  }
  assert.deepEqual(await evidence(), before)
  const delivered = await db.query(`SELECT src.id, h.reason FROM stock_positions src
    JOIN stock_positions dst USING(org_id,lot_id,handling_unit_id)
    LEFT JOIN active_quality_holds h ON (h.org_id,h.position_id)=(dst.org_id,dst.id)
    WHERE src.org_id=$1 AND src.lot_id=$2 AND src.physical_quantity=0
      AND dst.location_id=$3 AND dst.physical_quantity IN (298,300)`, [org, lotId, room])
  assert.equal(delivered.rowCount, 2)
  for (const row of delivered.rows) assert.equal(row.reason, row.id === position ? 'isolation' : null)
  assert.deepEqual((await db.query(`SELECT kind,count(*)::int AS n FROM stock_movements
    WHERE org_id=$1 GROUP BY kind ORDER BY kind`, [org])).rows, [
    { kind: 'opening_inventory', n: 4 }, { kind: 'warehouse_dispatch', n: 2 }, { kind: 'warehouse_transfer_receipt', n: 2 },
  ])
  const damage = '/inventory/received-damage'
  const [first] = expect(await send('GET', damage, chief), 200)
  assert.equal(first.quantity, '5')
  assert.deepEqual(expect(await send('GET', damage, qa), 200), [])
  const { positionId, sourceId } = first
  const report = { positionId, locationId: room, sourceId, quantity: '3', reason: 'Прокол', damageRevision: '1' }
  const signDamage = (key: string, index: number, amount = '3') => {
    const actor = [master, operator][index]
    return actor.sign(Buffer.from(['quality_hold_recorded', key, actor.author, actor.device, positionId, room,
      sourceId, amount, report.reason, '1'].join('\0')))
  }
  const invalidDamage = header(master.access)
  const signature = signDamage(invalidDamage['idempotency-key'], 0, '296')
  expect(await send('POST', damage, invalidDamage, { ...report, deviceSignature: signature }), 403)
  expect(await send('POST', damage, invalidDamage, { ...report, quantity: '296', deviceSignature: signature }), 409)
  const isolated = await raceAndReplay(damage, [master.access, operator.access], report, 200, 'stock_conflict', signDamage)
  const verifyDamage = async (physical: string, quantity: string) => {
    const p = (await stock()).find((p: { positionId: string }) => p.positionId === positionId)
    assert.deepEqual([p.physicalQuantity, p.isolatedQuantity, p.availableQuantity], [physical, quantity, '292'])
    const current = expect(await send('GET', queue, operator.access), 200).transfers.find((t: { positionId: string }) => t.positionId === positionId)
    assert.deepEqual([current.physicalQuantity, current.isolatedQuantity, current.availableQuantity], [physical, quantity, '292'])
    assert.equal((await db.query('SELECT sum(quantity)::text AS total FROM stock_movements WHERE position_id=$1',
      [positionId])).rows[0].total, physical)
  }
  await verifyDamage('300', '8')
  const writeoff = damage + '/writeoff'
  const approval = { positionId, locationId: room, sourceId: isolated.ack.eventId, quantity: '3', reason: 'Утверждено ОТК' }
  expect(await send('POST', writeoff, header(qa), approval), 404)
  expect(await send('POST', writeoff, header(master.access), approval), 403)
  expect(await send('POST', writeoff, header(chief), { ...approval, quantity: '2' }), 409)
  await owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [org, qaId, workshop])
  const debit = await raceAndReplay(writeoff, [qa, chief], approval, 200, 'stock_conflict')
  expect(await send('POST', writeoff, header(chief), approval), 409)
  expect(await send('POST', writeoff, debit.key, { ...approval, reason: 'Иное' }), 409, 'idempotency_mismatch')
  await verifyDamage('297', '5')
  const journal = expect(await send('GET', damage, qa), 200)
  assert.deepEqual(journal.map((r: { writeoffId: string }) => r.writeoffId), [null, debit.ack.eventId])
  assert.equal(journal[0].sourceId, sourceId)
  await owner.query('DELETE FROM employee_workshops WHERE employee_id=$1', [qaId])
  expect(await decide({}, attempts[accepted]), 404)
  expect(await send('POST', '/inventory/receipts', header(warehouse), { ...inbound, arrivedAt: undefined }), 200)
  await assert.rejects(db.query('DELETE FROM opening_rows WHERE org_id=$1', [org]), { code: '42501' })
}

async function deviceLogin(owner: Pool, send: Parameters<typeof verifyWarehouseMaterialRequests>[0]['request'],
  org: string, employeeRole: string, workshop?: string, existing?: string) {
  const author = existing ?? randomUUID()
  const id = randomUUID()
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const login = 'receipt-' + author
  const password = 'Synthetic-Transfer-Receipt'
  if (!existing) await owner.query(`INSERT INTO employees (org_id,id,login,name,role,password_hash,must_change_password)
    VALUES ($1,$2,$3,'Учебный получатель',$4,$5,false)`, [org, author, login, employeeRole, await hashPassword(password)])
  if (workshop) await owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [org, author, workshop])
  await owner.query("INSERT INTO devices VALUES ($1,$2,$3,'approved',1)", [id, org, pair.publicKey.export({ type: 'spki', format: 'der' })])
  const nonce = expect(await send('POST', '/devices/' + id + '/challenge', undefined, {}), 200)
  const result = expect(await send('POST', '/auth/login', undefined, {
    organizationId: org, login, password, deviceId: id, challengeId: nonce.challengeId,
    deviceSignature: sign('sha256', Buffer.from(nonce.nonce, 'base64url'), pair.privateKey).toString('base64'),
  }), 200)
  return { access: { authorization: 'Bearer ' + result.sessionToken }, author, device: id,
    sign: (fields: Buffer) => sign('sha256', fields, pair.privateKey).toString('base64') }
}
