import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { LightMyRequestResponse } from 'fastify'
import type { Pool } from 'pg'
import { hashPassword, hashSecret } from '../db.js'

type Headers = Record<string, string>

function expect(response: LightMyRequestResponse, status: number, code?: string) {
  assert.equal(response.statusCode, status, response.body)
  if (code) assert.equal(response.json().code, code)
  return response.body ? response.json() : undefined
}

export async function verifyWarehouseMaterialRequests({
  owner, organizationId, otherOrg, firstOperation, secondOperation, firstSite, secondSite, materialId, chief, tech, login, request,
}: {
  owner: Pool; organizationId: string; otherOrg: string; firstOperation: string; secondOperation: string;
  firstSite: string; secondSite: string; materialId: string; chief: Headers; tech: Headers;
  login: (org: string, name: string, password: string) => Promise<Headers>;
  request: (method: 'GET' | 'POST', path: string, access?: Headers, body?: object) => Promise<LightMyRequestResponse>;
}) {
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
  const ids = optionsFixture.map(row => row.id)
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
}

async function seedPackageOptions(owner: Pool, { org, action, lot, expiredLot, shelf, room }: {
  org: string; action: string; lot: string; expiredLot: string; shelf: string; room: string;
}) {
  const eligible = [
    { id: randomUUID(), code: 'PICK-12', physical: '12.5' },
    { id: randomUUID(), code: 'PICK-4', physical: '4' },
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
    await owner.query(`INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,$4,'package')`,
      [org, row.id, row.lot, row.code])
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
