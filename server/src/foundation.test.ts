import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import test from 'node:test'
import type { InjectOptions, LightMyRequestResponse } from 'fastify'
import { buildApp } from './app.js'
import { bootstrap, connect, hashPassword, migrate, required } from './db.js'

const browserOrigin = 'https://mf-test.example'
const path = (segment: string) => '/api/v1' + segment
const keys = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const publicKey = (pair: ReturnType<typeof keys>) => pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')

function expect(response: LightMyRequestResponse, status: number, code?: string) {
  assert.equal(response.statusCode, status, response.body)
  if (code) assert.equal(response.json().code, code)
  return response.body ? response.json() : undefined
}

test('C1.1 using a fresh synthetic PostgreSQL database and the restricted runtime role', async t => {
  const owner = connect(required('C11_TEST_OWNER_URL'))
  const db = connect(required('C11_TEST_APP_URL'))
  t.after(async () => { await db.end(); await owner.end() })
  assert.equal((await owner.query("SELECT to_regclass('organizations')")).rows[0].to_regclass, null, 'Use a fresh synthetic test database')
  const role = required('APP_DB_ROLE')
  await migrate(owner, 'test', role)
  const installation = await owner.query('SELECT * FROM app_installation')
  await migrate(owner, 'test', role)
  assert.deepEqual((await owner.query('SELECT * FROM app_installation')).rows, installation.rows)
  assert.equal((await owner.query('SELECT count(*)::int AS count FROM c11_migrations')).rows[0].count, 1)
  assert.equal((await owner.query("SELECT to_regclass('production_orders')")).rows[0].to_regclass, null)
  await assert.rejects(migrate(owner, 'production', role), /different environment/)
  const initial = await Promise.allSettled([
    bootstrap(owner, 'test', 'Организация А', 'chief', 'Начальник А', ['Test A', 'Test B']),
    bootstrap(owner, 'test', 'Организация А', 'chief', 'Начальник А', ['Test A', 'Test B']),
  ])
  const ready = initial.find(result => result.status === 'fulfilled')
  assert.ok(ready)
  assert.equal(initial.filter(result => result.status === 'fulfilled').length, 1)
  const { organizationId, temporaryPassword } = ready.value
  const otherOrg = randomUUID()
  const otherEmployee = randomUUID()
  const otherWorkshop = randomUUID()
  const otherPassword = 'Other-Chiefs-Passphrase'
  await owner.query('INSERT INTO organizations VALUES ($1,$2)', [otherOrg, 'Синтетическая организация Б'])
  await owner.query('INSERT INTO workshops VALUES ($1,$2,$3)', [otherWorkshop, otherOrg, 'Другой участок'])
  await owner.query(`
    INSERT INTO employees (id,org_id,login,name,role,password_hash,must_change_password)
    VALUES ($1,$2,'chief','Чужой начальник','chief',$3,false)`, [otherEmployee, otherOrg, await hashPassword(otherPassword)])
  await assert.rejects(db.query("UPDATE security_audit SET reason='rewritten'"), { code: '42501' })
  await assert.rejects(db.query('CREATE TABLE unauthorized (id integer)'), { code: '42501' })
  const appOptions = { db, webOrigin: browserOrigin, signingSecret: randomBytes(32) }
  await assert.rejects(buildApp({ ...appOptions, environment: 'production' }), /different environment/)
  const app = await buildApp({ ...appOptions, environment: 'test' })
  t.after(() => app.close())
  const request = (method: InjectOptions['method'], segment: string, payload?: object, headers?: Record<string, string>,
    remoteAddress = '192.0.2.1') => app.inject({ method, url: path(segment), payload, headers, remoteAddress })
  const browserLogin = (org: string, login: string, password: string, origin = browserOrigin) =>
    request('POST', '/auth/login', { organizationId: org, login, password }, { origin })
  function webSession(response: LightMyRequestResponse) {
    const session = expect(response, 200)
    assert.equal(session.sessionToken, undefined)
    const cookie = response.headers['set-cookie']
    assert.equal(typeof cookie, 'string')
    assert.match(String(cookie), /; HttpOnly\b/)
    assert.match(String(cookie), /; Secure\b/)
    assert.match(String(cookie), /; SameSite=Strict\b/)
    assert.doesNotMatch(String(cookie), /; Domain=/i)
    return { cookie: String(cookie).split(';')[0], origin: browserOrigin, 'x-csrf-token': String(session.csrfToken) }
  }
  const header = (session: Record<string, string>, id = randomUUID()) => ({ ...session, 'idempotency-key': id })
  const bearer = (token: string) => ({ authorization: 'Bearer ' + token })
  let chief: Record<string, string>
  let operatorId: string
  let workshopId: string
  const operatorTemporary = 'Synthetic-Temporary-A'
  const operatorPassword = 'Synthetic-New-Password'
  const deviceId = randomUUID()
  const deviceKey = keys()
  const registration = { organizationId, deviceId, publicKey: publicKey(deviceKey) }

  async function challenge(id = deviceId) {
    return expect(await request('POST', `/devices/${id}/challenge`, {}), 200)
  }
  function androidRequest(nonce: { challengeId: string; nonce: string }, password: string, login = 'operator',
    pair = deviceKey, org = organizationId, id = deviceId) {
    return request('POST', '/auth/login', {
      organizationId: org, login, password, deviceId: id, challengeId: nonce.challengeId,
      deviceSignature: sign('sha256', Buffer.from(nonce.nonce, 'base64url'), pair.privateKey).toString('base64'),
    }, {}, '192.0.2.2')
  }

  await t.test('chief bootstrap and cookie protections, mandatory rotation', async () => {
    assert.equal(expect(await request('GET', '/environment'), 200).environment, 'test')
    expect(await request('GET', '/employees'), 401, 'authentication_required')
    expect(await browserLogin(organizationId, 'chief', temporaryPassword, 'https://untrusted.example'), 403)
    const temporary = webSession(await browserLogin(organizationId, 'chief', temporaryPassword))
    assert.equal(expect(await request('GET', '/auth/session', undefined, temporary), 200).status, 'password_change_required')
    expect(await request('GET', '/employees', undefined, temporary), 403, 'password_change_required')
    expect(await request('POST', '/auth/password', { newPassword: 'Chief-Locally-Set' }, { cookie: temporary.cookie, origin: browserOrigin }), 403)
    expect(await request('POST', '/auth/password', { newPassword: temporaryPassword }, temporary), 400)
    chief = webSession(await request('POST', '/auth/password', { newPassword: 'Chief-Locally-Set' }, temporary))
    expect(await request('GET', '/auth/session', undefined, temporary), 401)
    expect(await browserLogin(organizationId, 'chief', temporaryPassword), 401)
    assert.equal(expect(await request('GET', '/auth/session', undefined, chief), 200).status, 'active')
    workshopId = expect(await request('GET', '/workshops', undefined, chief), 200)[0].workshopId
  })

  await t.test('employee creation, live role constraints and organization boundaries', async () => {
    const input = { login: 'operator', name: 'Оператор А', temporaryPassword: operatorTemporary, role: 'operator', workshopIds: [workshopId] }
    expect(await request('POST', '/employees', input, header({ ...chief, origin: 'https://untrusted.example' })), 403)
    expect(await request('POST', '/employees', { ...input, role: 'chief' }, header(chief)), 403)
    expect(await request('POST', '/employees', { ...input, role: ['operator', 'qa'] }, header(chief)), 400)
    expect(await request('POST', '/employees', { ...input, workshopIds: [otherWorkshop] }, header(chief)), 400)
    const retryHeaders = header(chief)
    const [first, second] = await Promise.all([
      request('POST', '/employees', input, retryHeaders), request('POST', '/employees', input, retryHeaders),
    ])
    const created = expect(first, 201)
    operatorId = created.employeeId
    assert.deepEqual(expect(second, 201), created)
    expect(await request('POST', '/employees', { ...input, temporaryPassword: 'Changed-Secret' }, retryHeaders), 409, 'idempotency_mismatch')
    expect(await request('POST', '/employees', input, header(chief)), 409)
    expect(await browserLogin(organizationId, 'operator', operatorTemporary), 403, 'permission_denied')
    const other = webSession(await browserLogin(otherOrg, 'chief', otherPassword))
    assert.deepEqual(expect(await request('GET', `/employees?organizationId=${organizationId}`, undefined, other), 200)
      .map((row: { employeeId: string }) => row.employeeId), [otherEmployee])
    assert.deepEqual(expect(await request('GET', '/workshops', undefined, other), 200)
      .map((row: { workshopId: string }) => row.workshopId), [otherWorkshop])
    expect(await request('PATCH', `/employees/${operatorId}`, { blocked: true }, header(other)), 404)
    expect(await request('POST', `/employees/${operatorId}/password-reset`, { temporaryPassword: 'Synthetic-Other-Reset' }, header(other)), 404)
    await assert.rejects(owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)',
      [organizationId, operatorId, otherWorkshop]), { code: '23503' })
    const row = (await owner.query('SELECT password_hash FROM employees WHERE id=$1', [operatorId])).rows[0]
    assert.match(row.password_hash, /^\$argon2id\$/)
    assert.equal(created.temporaryPassword, undefined)
  })

  let operator: string
  let androidChief: string
  await t.test('Keystore-compatible challenge, pending and approval, initial password and protected profile', async () => {
    const enrollment = header({})
    expect(await request('POST', '/devices', registration), 400)
    expect(await request('POST', '/devices', { ...registration, publicKey: 'a2V5' }, enrollment), 400)
    const pending = expect(await request('POST', '/devices', registration, enrollment), 201)
    assert.equal(pending.status, 'pending')
    assert.deepEqual(expect(await request('POST', '/devices', registration, enrollment), 201), pending)
    expect(await request('POST', '/devices', { ...registration, publicKey: publicKey(keys()) }, enrollment), 409)
    expect(await request('POST', `/devices/${deviceId}/challenge`, {}), 403, 'device_not_approved')
    const other = webSession(await browserLogin(otherOrg, 'chief', otherPassword))
    assert.deepEqual(expect(await request('GET', '/devices', undefined, other), 200), [])
    assert.deepEqual(expect(await request('GET', '/devices', undefined, chief), 200), [pending])
    const decision = { status: 'approved', reason: 'Синтетическая проверка телефона' }
    expect(await request('POST', `/devices/${deviceId}/decision`, decision, header(other)), 403)
    const approvalHeaders = header(chief)
    const approval = expect(await request('POST', `/devices/${deviceId}/decision`, decision, approvalHeaders), 200)
    assert.deepEqual(approval, { deviceId, status: 'approved', approvalEpoch: 1 })
    assert.deepEqual(expect(await request('POST', `/devices/${deviceId}/decision`, decision, approvalHeaders), 200), approval)
    assert.equal(expect(await request('POST', '/devices', registration, header({})), 201).status, 'approved')
    const wrong = await challenge()
    expect(await androidRequest(wrong, operatorTemporary, 'operator', keys()), 403, 'device_not_approved')
    expect(await androidRequest(wrong, operatorTemporary), 403, 'device_not_approved')
    const nonce = await challenge()
    expect(await androidRequest(nonce, otherPassword, 'chief', deviceKey, otherOrg), 403)
    const initial = expect(await androidRequest(nonce, operatorTemporary), 200)
    expect(await androidRequest(nonce, operatorTemporary), 403, 'device_not_approved')
    assert.equal(initial.status, 'password_change_required')
    assert.equal(initial.csrfToken, undefined)
    expect(await request('GET', '/me', undefined, bearer(initial.sessionToken)), 403, 'password_change_required')
    expect(await request('GET', '/employees', undefined, bearer(initial.sessionToken)), 403, 'password_change_required')
    const active = expect(await request('POST', '/auth/password', { newPassword: operatorPassword }, bearer(initial.sessionToken)), 200)
    assert.equal(active.status, 'active')
    operator = active.sessionToken
    expect(await request('GET', '/me', undefined, bearer(initial.sessionToken)), 401)
    expect(await androidRequest(await challenge(), operatorTemporary), 401)
    const profile = expect(await request('GET', '/me', undefined, bearer(operator)), 200)
    assert.deepEqual(profile, {
      employee: { employeeId: operatorId, name: 'Оператор А', role: 'operator', workshopIds: [workshopId] },
      workshops: [{ workshopId, code: 'Test A' }],
    })
    for (const employee of expect(await request('GET', '/employees', undefined, bearer(operator)), 200)) {
      assert.deepEqual(Object.keys(employee).sort(), ['employeeId', 'name', 'role', 'workshopIds'])
      assert.notEqual(employee.employeeId, otherEmployee)
    }
    expect(await request('PATCH', `/employees/${operatorId}`, { role: 'qa' }, header(bearer(operator))), 403)
    expect(await request('GET', '/devices', undefined, bearer(operator)), 403)
    expect(await request('GET', '/workshops', undefined, bearer(operator)), 403)
    expect(await request('PATCH', `/employees/${operatorId}`, { role: 'qa', workshopIds: [] }, header(chief)), 200)
    const updated = expect(await request('GET', '/me', undefined, bearer(operator)), 200)
    assert.equal(updated.employee.role, 'qa')
    assert.deepEqual(updated.workshops, [])
    androidChief = expect(await androidRequest(await challenge(), 'Chief-Locally-Set', 'chief'), 200).sessionToken
  })

  await t.test('reset, blocking, revocation, repeat approval, and logout', async () => {
    const resetPassword = 'Synthetic-Reset-Password'
    const second = expect(await androidRequest(await challenge(), operatorPassword), 200).sessionToken
    const reset = { temporaryPassword: resetPassword }
    const resetHeaders = header(chief)
    expect(await request('POST', `/employees/${operatorId}/password-reset`, reset, resetHeaders), 204)
    expect(await request('POST', `/employees/${operatorId}/password-reset`, reset, resetHeaders), 204)
    expect(await request('GET', '/me', undefined, bearer(operator)), 401)
    expect(await request('GET', '/me', undefined, bearer(second)), 401)
    const reauth = expect(await androidRequest(await challenge(), resetPassword), 200)
    assert.equal(reauth.status, 'password_change_required')
    const active = expect(await request('POST', '/auth/password', { newPassword: 'Synthetic-Changed-Again' }, bearer(reauth.sessionToken)), 200)
    const blocked = expect(await request('PATCH', `/employees/${operatorId}`, { blocked: true }, header(chief)), 200)
    assert.equal(blocked.blocked, true)
    expect(await request('GET', '/me', undefined, bearer(active.sessionToken)), 401)
    expect(await androidRequest(await challenge(), 'Synthetic-Changed-Again'), 403, 'account_blocked')
    expect(await request('GET', '/me', undefined, bearer(androidChief)), 200)
    const beforeRevoke = await challenge()
    const revoked = expect(await request('POST', `/devices/${deviceId}/decision`, { status: 'revoked', reason: 'Синтетическая утрата устройства' }, header(chief)), 200)
    assert.equal(revoked.approvalEpoch, 2)
    expect(await request('GET', '/me', undefined, bearer(androidChief)), 401)
    expect(await request('POST', `/devices/${deviceId}/challenge`, {}), 403, 'device_not_approved')
    const reapproved = expect(await request('POST', `/devices/${deviceId}/decision`, { status: 'approved', reason: 'Устройство найдено' }, header(chief)), 200)
    assert.equal(reapproved.approvalEpoch, 3)
    expect(await androidRequest(beforeRevoke, 'Chief-Locally-Set', 'chief'), 403)
    expect(await request('GET', '/me', undefined, bearer(androidChief)), 401)
    const fresh = expect(await androidRequest(await challenge(), 'Chief-Locally-Set', 'chief'), 200)
    expect(await request('POST', '/auth/logout', {}, bearer(fresh.sessionToken)), 204)
    expect(await request('GET', '/me', undefined, bearer(fresh.sessionToken)), 401)
    expect(await request('POST', '/auth/logout', undefined, chief), 204)
    expect(await request('GET', '/employees', undefined, chief), 401)
    expect(await request('POST', '/auth/offline-permit', {}, chief), 404)
  })

  await t.test('security audit and rate limiting', async () => {
    const audit = await owner.query('SELECT action,detail,reason FROM security_audit WHERE org_id=$1', [organizationId])
    const actions = audit.rows.map(row => row.action)
    for (const action of ['chief_bootstrapped', 'login', 'login_denied', 'employee_created', 'employee_updated',
      'password_changed', 'password_reset', 'device_registered', 'device_approved', 'device_revoked', 'logout']) {
      assert.ok(actions.includes(action), action)
    }
    assert.equal(actions.filter(action => action === 'employee_created').length, 1)
    assert.equal(actions.filter(action => action === 'password_reset').length, 1)
    assert.ok(!JSON.stringify(audit.rows).includes(operatorTemporary))
    const responses = await Promise.all(Array.from({ length: 31 }, () =>
      request('POST', `/devices/${randomUUID()}/challenge`, {}, {}, '192.0.2.3')))
    assert.equal(responses.at(-1)?.statusCode, 429)
    assert.equal(responses.at(-1)?.json().code, 'rate_limited')
  })
})
