import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { LightMyRequestResponse } from 'fastify'
import type { Pool } from 'pg'
import { hashPassword } from '../db.js'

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
  request: (method: 'GET' | 'POST', path: string, access?: Headers) => Promise<LightMyRequestResponse>;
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
}
