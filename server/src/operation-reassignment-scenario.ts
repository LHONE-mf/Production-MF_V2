import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { InjectOptions, LightMyRequestResponse } from 'fastify'
import type { Pool } from 'pg'

type Headers = Record<string, string>

export async function verifyOperationReassignment({
  request, db, owner, target, workshopId, operatorId, replacementId, supervisorId, nonoperatorId,
  master, assigned, secondOperator, chief, foreign,
}: {
  request: (method: InjectOptions['method'], segment: string, payload?: object, headers?: Headers) => Promise<LightMyRequestResponse>;
  db: Pool; owner: Pool; target: string; workshopId: string; operatorId: string; replacementId: string;
  supervisorId: string; nonoperatorId: string; master: Headers; assigned: Headers; secondOperator: Headers;
  chief: Headers; foreign: Headers;
}) {
  function expect(response: LightMyRequestResponse, status: number, code?: string) {
    assert.equal(response.statusCode, status, response.body)
    if (code) assert.equal(response.json().code, code)
    return response.body ? response.json() : undefined
  }
  const header = (session: Headers) => ({ ...session, 'idempotency-key': randomUUID() })
  const queue = (access: Headers, path = '/operations?workshopId=' + workshopId) => request('GET', path, undefined, access)
  const personal = '/operations/my-assignments?workshopId=' + workshopId
  const setScope = (employeeId: string, workshopIds: string[]) =>
    request('PATCH', '/employees/' + employeeId, { workshopIds }, header(chief))
  const path = '/operations/' + target + '/assignment'
  const read = (access: Headers = master) => request('GET', path, undefined, access)
  const replace = (access: Headers, employeeId: string, baseRevision = 1) =>
    request('PATCH', path, { employeeId, baseRevision }, access)
  const original = (await db.query('SELECT * FROM operation_assignments WHERE operation_id=$1', [target])).rows[0]
  const unchanged = async () => (await owner.query(`
    SELECT
      (SELECT jsonb_agg(v ORDER BY id) FROM production_order_versions v) AS snapshots,
      (SELECT jsonb_agg(i ORDER BY operation_id) FROM operation_issues i) AS issues,
      (SELECT jsonb_agg(s ORDER BY id) FROM stock_positions s) AS positions,
      (SELECT jsonb_agg(m ORDER BY id) FROM stock_movements m) AS movements`)).rows[0]
  const before = await unchanged()
  const common = expect(await queue(assigned), 200)
  assert.deepEqual(expect(await read(), 200), { employeeId: operatorId, revision: 1 })
  expect(await read(assigned), 403)
  expect(await read(foreign), 404)
  expect(await replace(header(foreign), replacementId), 404)
  expect(await replace(header(assigned), replacementId), 403)
  expect(await replace(header(master), operatorId), 400)
  expect(await replace(header(master), nonoperatorId), 403)
  expect(await setScope(replacementId, []), 200)
  expect(await replace(header(master), replacementId), 403)
  expect(await setScope(replacementId, [workshopId]), 200)
  expect(await setScope(supervisorId, []), 200)
  expect(await replace(header(master), replacementId), 404)
  expect(await setScope(supervisorId, [workshopId]), 200)
  assert.deepEqual(expect(await queue(assigned, personal), 200), [target])
  assert.deepEqual(expect(await queue(secondOperator, personal), 200), [])

  const keys = [header(master), header(master)]
  const replies = await Promise.all(keys.map(access => replace(access, replacementId)))
  const winner = replies.findIndex(response => response.statusCode === 200)
  assert.notEqual(winner, -1)
  const receipt = expect(replies[winner], 200)
  expect(replies[1 - winner], 409, 'version_stale')
  assert.deepEqual(receipt, { operationId: target, versionId: original.order_version_id, employeeId: replacementId,
    revision: 2, assignedAt: new Date(receipt.assignedAt).toISOString(), authorId: supervisorId })
  assert.deepEqual(expect(await replace(keys[winner], replacementId), 200), receipt)
  expect(await replace(keys[winner], operatorId, 2), 409, 'idempotency_mismatch')
  expect(await replace(header(master), operatorId), 409, 'version_stale')
  assert.deepEqual(expect(await read(), 200), { employeeId: replacementId, revision: 2 })
  assert.deepEqual(expect(await queue(assigned, personal), 200), [])
  assert.deepEqual(expect(await queue(secondOperator, personal), 200), [target])
  assert.deepEqual(expect(await queue(assigned), 200), common)
  assert.deepEqual(expect(await queue(secondOperator), 200), common)
  expect(await setScope(supervisorId, []), 200)
  expect(await replace(keys[winner], replacementId), 404)
  expect(await setScope(supervisorId, [workshopId]), 200)
  expect(await request('POST', '/auth/logout', {}, master), 204)
  expect(await replace(keys[winner], replacementId), 401)
  const history = await db.query('SELECT * FROM operation_assignments WHERE operation_id=$1 ORDER BY revision', [target])
  assert.deepEqual(history.rows[0], original)
  assert.equal(history.rowCount, 2)
  assert.equal(history.rows[1].reason, null)
  assert.deepEqual((await owner.query(`
    SELECT actor_id,employee_id,detail->>'previousEmployeeId' AS previous_employee_id
    FROM security_audit WHERE action='operation_reassigned'`)).rows,
  [{ actor_id: supervisorId, employee_id: replacementId, previous_employee_id: operatorId }])
  assert.equal((await owner.query("SELECT 1 FROM command_idempotency WHERE operation='operation_reassign'")).rowCount, 1)
  assert.deepEqual(await unchanged(), before)
}
