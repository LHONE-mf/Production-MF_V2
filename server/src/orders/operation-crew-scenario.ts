import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { InjectOptions, LightMyRequestResponse } from 'fastify'
import type { Pool } from 'pg'

type Headers = Record<string, string>

export async function verifyCrewAssignment({
  db, owner, operationId, workshopId, chief, foreign, foreignEmployeeId, request, signIn,
}: {
  db: Pool; owner: Pool; operationId: string; workshopId: string; chief: Headers; foreign: Headers; foreignEmployeeId: string;
  request: (method: InjectOptions['method'], path: string, body?: object, access?: Headers) => Promise<LightMyRequestResponse>;
  signIn: (login: string, temporaryPassword: string) => Promise<Headers>;
}) {
  function expect(response: LightMyRequestResponse, status: number, code?: string) {
    assert.equal(response.statusCode, status, response.body)
    if (code) assert.equal(response.json().code, code)
    return response.body ? response.json() : undefined
  }
  const command = (access: Headers) => ({ ...access, 'idempotency-key': randomUUID() })
  const path = '/operations/' + operationId + '/assignment'
  const personal = '/operations/my-assignments?workshopId=' + workshopId
  const common = '/operations?workshopId=' + workshopId
  const read = (path: string, access: Headers) => request('GET', path, undefined, access)
  const createEmployee = async (login: string, role = 'operator') => {
    const password = 'Synthetic-Crew-' + randomUUID()
    const { employeeId } = expect(await request('POST', '/employees',
      { login, name: login, temporaryPassword: password, role, workshopIds: [workshopId] }, command(chief)), 201)
    return { employeeId: String(employeeId), access: await signIn(login, password), activePassword: password + '-Changed' }
  }
  const [lead, member, outsider] = [await createEmployee('crew-lead'), await createEmployee('crew-member'),
    await createEmployee('crew-observer')]
  const roster = { employeeIds: [member.employeeId, lead.employeeId], responsibleEmployeeId: lead.employeeId, reason: 'Синтетический состав' }
  const assign = (body: object, access = command(chief)) => request('POST', path, body, access)
  const updateEmployee = (id: string, body: object) => request('PATCH', '/employees/' + id, body, command(chief))
  const protectedState = async () => (await owner.query(`
    SELECT
      (SELECT jsonb_agg(v ORDER BY id) FROM production_order_versions v) AS snapshots,
      (SELECT jsonb_agg(i ORDER BY operation_id) FROM operation_issues i) AS issues,
      (SELECT jsonb_agg(s ORDER BY id) FROM stock_positions s) AS positions,
      (SELECT jsonb_agg(m ORDER BY id) FROM stock_movements m) AS movements`)).rows[0]
  const before = await protectedState()
  const rows = expect(await read(common, outsider.access), 200)
  for (const operator of [lead, member, outsider]) {
    assert.deepEqual(expect(await read(personal, operator.access), 200), [])
  }
  expect(await assign(roster, command(foreign)), 404)
  expect(await assign({ ...roster, responsibleEmployeeId: outsider.employeeId }), 400)
  expect(await assign({ employeeIds: [lead.employeeId, lead.employeeId.toUpperCase()], reason: roster.reason }), 400)
  expect(await assign({ ...roster, employeeIds: [lead.employeeId, foreignEmployeeId] }), 403)
  expect(await updateEmployee(member.employeeId, { blocked: true }), 200)
  expect(await assign(roster), 403)
  expect(await updateEmployee(member.employeeId, { blocked: false, workshopIds: [] }), 200)
  expect(await assign(roster), 403)
  expect(await updateEmployee(member.employeeId, { workshopIds: [workshopId] }), 200)
  assert.equal((await db.query('SELECT 1 FROM operation_assignments WHERE operation_id=$1', [operationId])).rowCount, 0)
  // Blocking an operator revokes the previous session.
  const memberAccess = await signIn('crew-member', member.activePassword)

  const access = command(chief)
  const saved = expect(await assign(roster, access), 200)
  const employeeIds = [...roster.employeeIds].sort()
  assert.deepEqual(saved.assignment, { employeeIds, responsibleEmployeeId: lead.employeeId, reason: roster.reason,
    authorId: expect(await read('/me', chief), 200).employee.employeeId,
    assignedAt: new Date(saved.assignment.assignedAt).toISOString() })
  const originalReplay = await assign({ ...roster, employeeIds }, access)
  assert.deepEqual(expect(originalReplay, 200), saved)
  expect(await assign({ ...roster, responsibleEmployeeId: member.employeeId }, access), 409, 'idempotency_mismatch')
  expect(await assign({ employeeId: lead.employeeId, reason: roster.reason }), 409, 'version_stale')
  expect(await request('PATCH', path, { employeeId: outsider.employeeId, baseRevision: 1 }, command(chief)), 409, 'version_stale')
  expect(await assign(roster, command(lead.access)), 403)
  expect(await read(path, lead.access), 403)
  assert.deepEqual(expect(await read(path, chief), 200), { employeeIds, responsibleEmployeeId: lead.employeeId, revision: 1 })

  for (const access of [lead.access, memberAccess]) {
    assert.deepEqual(expect(await read(personal, access), 200), [operationId])
    assert.deepEqual(expect(await read(common, access), 200), rows)
  }
  assert.deepEqual(expect(await read(personal, outsider.access), 200), [])
  assert.deepEqual(expect(await read(common, outsider.access), 200), rows)
  const stored = (await db.query(`
    SELECT employee_id,crew_employee_ids,responsible_employee_id,revision FROM operation_assignments WHERE operation_id=$1`,
  [operationId])).rows
  assert.deepEqual(stored, [{ employee_id: null, crew_employee_ids: employeeIds, responsible_employee_id: lead.employeeId, revision: 1 }])
  const audit = (await owner.query(`
    SELECT actor_id,employee_id,detail->'employeeIds' AS members,detail->>'responsibleEmployeeId' AS responsible
    FROM security_audit WHERE action='operation_assigned' AND detail->>'operationId'=$1`, [operationId])).rows
  assert.deepEqual(audit, [{ actor_id: saved.assignment.authorId, employee_id: null, members: employeeIds, responsible: lead.employeeId }])

  const history = () => db.query('SELECT * FROM operation_assignments WHERE operation_id=$1 ORDER BY revision', [operationId])
  const original = (await history()).rows[0]
  const master = await createEmployee('crew-master', 'supervisor')
  const nextIds = [lead.employeeId, outsider.employeeId].sort()
  const replacement = { employeeIds: nextIds, baseRevision: 1 }
  const replace = (body: object = replacement, access = command(master.access)) => request('PATCH', path, body, access)
  expect(await replace(replacement, command(lead.access)), 403)
  expect(await replace(replacement, command(foreign)), 404)
  expect(await replace({ ...replacement, employeeIds: [member.employeeId, outsider.employeeId] }), 400)
  expect(await replace({ ...replacement, employeeIds }), 400)
  expect(await replace({ ...replacement, employeeIds: [...nextIds, member.employeeId] }), 400)
  expect(await replace({ ...replacement, employeeIds: [lead.employeeId, foreignEmployeeId] }), 403)
  expect(await updateEmployee(master.employeeId, { workshopIds: [] }), 200)
  expect(await replace(), 404)
  expect(await updateEmployee(master.employeeId, { workshopIds: [workshopId] }), 200)
  assert.deepEqual((await history()).rows, [original])

  const keys = [command(master.access), command(master.access)]
  const replies = await Promise.all(keys.map(key => replace(replacement, key)))
  for (const actor of [lead.access, memberAccess, outsider.access, master.access]) {
    const data = expect(await read('/sync/critical', actor), 200).changes[0].data
    assert.deepEqual(data.assignmentIds, actor === master.access ? undefined : actor === memberAccess ? [] : [operationId])
  }
  const winner = replies.findIndex(response => response.statusCode === 200)
  assert.notEqual(winner, -1)
  const changed = expect(replies[winner], 200)
  expect(replies[1 - winner], 409, 'version_stale')
  assert.deepEqual(changed, {
    operationId, versionId: saved.versionId, employeeIds: nextIds, responsibleEmployeeId: lead.employeeId,
    revision: 2, authorId: master.employeeId, assignedAt: new Date(changed.assignedAt).toISOString(),
  })
  const changedKey = keys[winner]
  const replay = await replace(replacement, changedKey)
  assert.deepEqual(expect(replay, 200), changed)
  assert.equal((await replace({ ...replacement, employeeIds: [...nextIds].reverse() }, changedKey)).body, replay.body)
  expect(await replace({ ...replacement, employeeIds }, changedKey), 409, 'idempotency_mismatch')
  expect(await replace(), 409, 'version_stale')
  assert.deepEqual(expect(await read(path, chief), 200), { employeeIds: nextIds, responsibleEmployeeId: lead.employeeId, revision: 2 })
  assert.deepEqual(expect(await read(personal, lead.access), 200), [operationId])
  assert.deepEqual(expect(await read(personal, outsider.access), 200), [operationId])
  assert.deepEqual(expect(await read(personal, memberAccess), 200), [])
  for (const user of [lead.access, memberAccess, outsider.access]) {
    assert.deepEqual(expect(await read(common, user), 200), rows)
  }
  expect(await replace(replacement, command(lead.access)), 403)
  expect(await updateEmployee(master.employeeId, { workshopIds: [] }), 200)
  expect(await replace(replacement, changedKey), 404)
  expect(await request('POST', '/auth/logout', {}, master.access), 204)
  expect(await replace(replacement, changedKey), 401)
  const changes = (await history()).rows
  assert.equal(changes.length, 2)
  assert.deepEqual(changes[0], original)
  assert.equal(changes[1].author_id, master.employeeId)
  assert.equal((await assign(roster, access)).body, originalReplay.body)
  const changeAudit = (await owner.query(`
    SELECT actor_id,detail->>'previousRevision' AS previous_revision
    FROM security_audit WHERE action='operation_crew_reassigned' AND detail->>'operationId'=$1`, [operationId])).rows
  assert.deepEqual(changeAudit, [{ actor_id: master.employeeId, previous_revision: '1' }])
  assert.equal((await owner.query("SELECT 1 FROM command_idempotency WHERE operation='operation_reassign' AND actor_scope=$1",
    [master.employeeId])).rowCount, 1)
  assert.deepEqual(await protectedState(), before)
}
