import assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { InjectOptions, LightMyRequestResponse } from 'fastify'
import type { PoolClient } from 'pg'
import { buildApp } from './app.js'
import { verifyRawMaterialDemand } from './orders/raw-material-demand-scenario.js'
import { verifyCrewAssignment } from './orders/operation-crew-scenario.js'
import { verifyOperationReassignment } from './operation-reassignment-scenario.js'
import { signedDraftFields, signedEventFields } from './sync/sync-event.js'
import type { DraftEvent, Event } from './sync/sync-event.js'
import { manifestHash } from './sync/private-backups.js'
import { bootstrap, canonicalJson, connect, hashPassword, hashSecret, lockOrganization, migrate, required, roles, transaction } from './db.js'
const browserOrigin = 'https://mf-test.example'
const path = (segment: string) => '/api/v1' + segment
const keys = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const publicKey = (pair: ReturnType<typeof keys>) => pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')

function expect(response: LightMyRequestResponse, status: number, code?: string) {
  assert.equal(response.statusCode, status, response.body)
  if (code) assert.equal(response.json().code, code)
  return response.body ? response.json() : undefined
}

test('C1 and C2.1 using a fresh synthetic PostgreSQL database and the restricted runtime role', async t => {
  const owner = connect(required('C11_TEST_OWNER_URL'))
  const db = connect(required('C11_TEST_APP_URL'))
  t.after(async () => { await db.end(); await owner.end() })
  assert.equal((await owner.query("SELECT to_regclass('organizations')")).rows[0].to_regclass, null, 'Use a fresh synthetic test database')
  const role = required('APP_DB_ROLE')
  await migrate(owner, 'test', role)
  const installation = await owner.query('SELECT * FROM app_installation')
  await migrate(owner, 'test', role)
  assert.deepEqual((await owner.query('SELECT * FROM app_installation')).rows, installation.rows)
  assert.equal((await owner.query('SELECT count(*)::int AS count FROM c11_migrations')).rows[0].count, 17)
  assert.equal((await owner.query("SELECT count(*)::int AS count FROM production_orders")).rows[0].count, 0)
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
  const browserLogin = (org: string, login: string, password: string, origin = browserOrigin, remoteAddress?: string) =>
    request('POST', '/auth/login', { organizationId: org, login, password }, { origin }, remoteAddress)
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
  async function challenge(id = deviceId, remoteAddress?: string) {
    return expect(await request('POST', `/devices/${id}/challenge`, {}, {}, remoteAddress), 200)
  }
  function androidRequest(nonce: { challengeId: string; nonce: string }, password: string, login = 'operator',
    pair = deviceKey, org = organizationId, id = deviceId, remoteAddress = '192.0.2.2') {
    return request('POST', '/auth/login', {
      organizationId: org, login, password, deviceId: id, challengeId: nonce.challengeId,
      deviceSignature: sign('sha256', Buffer.from(nonce.nonce, 'base64url'), pair.privateKey).toString('base64'),
    }, {}, remoteAddress)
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

  type DraftEvent = Parameters<typeof signedDraftFields>[0]
  let oldDelivery: ReturnType<typeof bearer>
  let heldOriginal: DraftEvent
  let restoredAfterRevoke: () => Promise<LightMyRequestResponse>

  await t.test('private draft permissions, two-phase commits, replay, cursor and reconstruction', async t => {
    const mobile = bearer(androidChief)
    const draftId = randomUUID()
    const draftPath = '/production-orders/drafts/' + draftId
    const critical = expect(await request('GET', '/sync/critical', undefined, mobile), 200)
    assert.equal(critical.changes[0].data.canWriteDrafts, true)
    const authorId = critical.changes[0].id
    const permitHeaders = header(mobile)
    const bootMarker = '42'
    expect(await request('POST', '/auth/offline-permit', { bootMarker }, mobile), 400)
    expect(await request('POST', '/auth/offline-permit', { bootMarker }, header(chief)), 403)
    const permit = expect(await request('POST', '/auth/offline-permit', { bootMarker }, permitHeaders), 200)
    assert.deepEqual(expect(await request('POST', '/auth/offline-permit', { bootMarker }, permitHeaders), 200), permit)
    assert.equal(Date.parse(permit.expiresAt) - Date.parse(permit.issuedAt), 86_400_000)
    assert.deepEqual([permit.authorId, permit.deviceId, permit.environment, permit.organizationId],
      [authorId, deviceId, 'test', organizationId])
    assert.deepEqual(expect(await request('POST', '/auth/offline-permit', { bootMarker }, header(bearer(operator))), 200).scopes,
      ['profile.read'])
    expect(await request('GET', '/sync/compatibility?clientVersion=c1.2', undefined, mobile), 200)
    expect(await request('GET', '/sync/compatibility?clientVersion=old', undefined, mobile), 426)
    expect(await request('POST', '/sync/ack', { stream: 'critical', cursor: critical.cursor }, mobile), 204)
    const signEvent = (event: DraftEvent) => ({
      ...event, deviceSignature: sign('sha256', signedDraftFields(event), deviceKey.privateKey).toString('base64'),
    })
    function event(baseRevision: number, title: string, dependencies: string[] = []): DraftEvent {
      return signEvent({
        envelopeVersion: 1, type: 'draft_saved', eventId: randomUUID(), authorId, deviceId,
        occurredAt: permit.issuedAt, dependencies, files: [],
        offlineProof: { signedPermit: permit.signedPermit, anchorId: permit.permitId, bootMarker, elapsedMillis: 0 },
        payload: { draftId, baseRevision, spec: { title, description: 'Неполный черновик\nТолько владельцу' } },
      })
    }
    const initial = event(0, 'Работа без Wi-Fi')
    const privateItem = { itemId: randomUUID(), sku: 'DRAFT-ONLY', name: 'Синтетическая позиция', kind: 'finished', unit: 'шт.' } as const
    const first = signEvent({ ...initial, payload: { ...initial.payload, spec: { ...initial.payload.spec, proposedItems: [privateItem] } } })
    const second = event(1, 'Правка', [first.eventId])
    const submit = (original: DraftEvent, session = mobile) => request('POST', '/sync/events', original, session)
    const readEvent = (id: string, session: Record<string, string> = mobile) => request('GET', '/sync/events/' + id, undefined, session)
    expect(await submit({ ...first, envelopeVersion: 999 }), 426)
    expect(await submit({ ...first, payload: { ...first.payload, spec: { title: 'подмена', description: '' } } }), 403, 'invalid_offline_proof')
    expect(await submit({ ...first, payload: { ...first.payload, spec: { ...first.payload.spec,
      proposedItems: [{ ...privateItem, unit: 'г' }] } } }), 403, 'invalid_offline_proof')
    expect(await submit(first, bearer(operator)), 403, 'permission_denied')
    const original = JSON.stringify(first, null, 2)
    const received = expect(await app.inject({ method: 'POST', url: path('/sync/events'),
      payload: original, headers: { ...mobile, 'content-type': 'application/json' } }), 202)
    assert.equal(received.deliveryStatus, 'received')
    assert.equal(received.processingStatus, 'received')
    assert.deepEqual(expect(await readEvent(first.eventId), 200), received)
    expect(await request('GET', draftPath, undefined, mobile), 404)
    assert.equal(expect(await submit(second), 202).processingStatus, 'received')
    assert.equal(expect(await submit(second), 200).processingStatus, 'waiting_dependency')
    await owner.query(`CREATE FUNCTION synthetic_change_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic projection failure'; END
      $$;
      CREATE TRIGGER synthetic_change_failure BEFORE INSERT ON server_changes FOR EACH ROW EXECUTE FUNCTION synthetic_change_failure()`)
    try {
      expect(await submit(first), 503, 'storage_unavailable')
      assert.equal(expect(await readEvent(first.eventId), 200).processingStatus, 'received')
      expect(await request('GET', draftPath, undefined, mobile), 404)
    } finally {
      await owner.query('DROP TRIGGER synthetic_change_failure ON server_changes; DROP FUNCTION synthetic_change_failure()')
    }
    const committed = await submit(first)
    assert.equal(committed.statusCode, 200)
    // The client can lose the response after apply has committed.
    const replay = expect(await submit(first), 200)
    assert.equal(replay.processingStatus, 'applied')
    assert.equal(replay.revision, 2)
    assert.equal(expect(await submit(second), 200).processingStatus, 'applied')
    const confirmed = expect(await request('GET', draftPath, undefined, mobile), 200)
    assert.equal(confirmed.revision, 2)
    assert.deepEqual(confirmed.spec.proposedItems, [privateItem])
    assert.deepEqual(expect(await request('GET', '/items', undefined, chief), 200).items, [])
    assert.equal((await owner.query('SELECT original FROM server_events WHERE event_id=$1', [first.eventId])).rows[0].original, original)
    await assert.rejects(db.query("UPDATE server_events SET original='modified'"), { code: '42501' })
    await assert.rejects(db.query('DELETE FROM event_variants'), { code: '42501' })
    await assert.rejects(db.query('DELETE FROM server_changes'), { code: '42501' })

    const afterReplay = await owner.query('SELECT count(*)::integer AS count FROM server_changes WHERE draft_id=$1', [draftId])
    assert.equal(afterReplay.rows[0].count, 2)
    const webHeaders = header(chief)
    const webEdit = { baseRevision: 2, spec: { title: 'Правка из веб-сессии', description: '', projectParameters: { version: 1, projectCode: 'TEST' } } }
    expect(await request('PUT', draftPath, { ...webEdit, spec: { ...webEdit.spec, projectParameters: { version: 2 } } }, header(chief)), 400)
    expect(await request('PUT', draftPath, webEdit, header(mobile)), 403)
    expect(await request('PUT', draftPath, webEdit, { ...webHeaders, origin: 'https://wrong.example' }), 403)
    const webSaved = expect(await request('PUT', draftPath, webEdit, webHeaders), 200)
    assert.deepEqual(expect(await request('PUT', draftPath, webEdit, webHeaders), 200), webSaved)
    assert.equal(webSaved.revision, 3)
    assert.deepEqual(webSaved.spec.proposedItems, [privateItem], 'C1 editor omissions preserve private items')
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM items')).rows[0].count, 0)
    const stale = event(2, 'Конкурирующая копия')
    assert.equal(expect(await submit(stale), 202).processingStatus, 'received')
    const conflict = expect(await submit(stale), 200)
    assert.equal(conflict.processingStatus, 'conflict')
    assert.equal(conflict.reasonCode, 'version_stale')
    assert.equal(expect(await request('GET', draftPath, undefined, mobile), 200).spec.title, webEdit.spec.title)
    const variant = signEvent({ ...stale, payload: { ...stale.payload, spec: { title: 'Вариант', description: '' } } })
    const mismatch = expect(await submit(variant), 409, 'idempotency_mismatch')
    assert.equal(expect(await submit(variant), 409).conflictId, mismatch.conflictId)
    assert.equal((await owner.query('SELECT count(*)::integer AS count FROM event_variants WHERE event_id=$1', [stale.eventId])).rows[0].count, 1)

    const invalidTime = event(3, 'Свидетельство времени')
    const lateProof = signEvent({ ...invalidTime,
      occurredAt: permit.expiresAt, offlineProof: { ...invalidTime.offlineProof!, elapsedMillis: 86_400_000 } })
    expect(await submit(lateProof), 202)
    assert.equal(expect(await submit(lateProof), 200).reasonCode, 'invalid_offline_proof')

    const other = webSession(await browserLogin(otherOrg, 'chief', otherPassword))
    expect(await request('GET', draftPath, undefined, other), 404)
    assert.deepEqual(expect(await request('GET', '/items', undefined, other), 200).items, [])
    expect(await readEvent(first.eventId, other), 404)
    expect(await request('PUT', draftPath, webEdit, header(other)), 404)
    expect(await request('GET', draftPath, undefined, bearer(operator)), 403)
    expect(await readEvent(first.eventId, bearer(operator)), 403)
    assert.deepEqual(expect(await request('GET', '/sync/regular', undefined, bearer(operator)), 200).changes, [])
    const regular = expect(await request('GET', '/sync/regular', undefined, mobile), 200)
    assert.deepEqual(regular.changes.map((c: { data: { revision: number } }) => c.data.revision), [1, 2, 3])
    expect(await request('POST', '/sync/ack', { stream: 'regular', cursor: regular.cursor }, mobile), 204)
    const empty = expect(await request('GET', '/sync/regular?cursor=' + regular.cursor, undefined, mobile), 200)
    assert.deepEqual(empty.changes, [])
    expect(await request('GET', '/sync/regular?cursor=' + critical.cursor, undefined, mobile), 409, 'snapshot_required')
    expect(await request('GET', '/sync/regular?cursor=' + regular.cursor, undefined, bearer(operator)), 409, 'snapshot_required')
    const snapshot = expect(await request('GET', '/sync/snapshot', undefined, mobile), 200)
    assert.equal(snapshot.critical.asOf, snapshot.regular.asOf)
    assert.deepEqual(snapshot.regular.changes.map((c: { data: unknown }) => c.data), [webSaved])

    const otherDevice = randomUUID()
    const pair = keys()
    expect(await request('POST', '/devices', { organizationId, deviceId: otherDevice, publicKey: publicKey(pair) }, header({})), 201)
    expect(await request('POST', '/devices/' + otherDevice + '/decision',
      { status: 'approved', reason: 'Восстановление на устройстве' }, header(chief)), 200)
    const fresh = bearer(expect(await androidRequest(await challenge(otherDevice), 'Chief-Locally-Set', 'chief', pair,
      organizationId, otherDevice), 200).sessionToken)
    assert.deepEqual(expect(await request('GET', '/sync/snapshot', undefined, fresh), 200).regular.changes, [])
    assert.equal(expect(await request('GET', draftPath, undefined, fresh), 200).revision, 3)
    assert.deepEqual(expect(await request('GET', '/sync/snapshot', undefined, fresh), 200).regular.changes.map(
      (c: { data: unknown }) => c.data), [webSaved])
    expect(await request('GET', '/sync/regular?cursor=' + regular.cursor, undefined, fresh), 409, 'snapshot_required')

    await t.test('encrypted archives, idempotency, private recovery and destination device proof', async () => {
      const backup = (original: DraftEvent) => {
        const fields = { sourceDeviceId: deviceId, originals: [JSON.stringify(original, null, 2)],
          queue: [{ eventId: original.eventId, state: 'pending' }], files: [] }
        return { ...fields, formatVersion: 1, events: [original], manifestSha256: manifestHash(fields).toString('hex') }
      }
      const source = event(0, 'Частная резервная копия')
      const copy = signEvent({ ...source, payload: { ...source.payload, draftId: randomUUID() } })
      const body = backup(copy)
      const route = '/sync/private-backups/' + copy.eventId
      expect(await request('GET', '/sync/compatibility?clientVersion=c1.3', undefined, mobile), 200)
      expect(await request('PUT', route, { ...body, manifestSha256: '0'.repeat(64) }, mobile), 400, 'checksum_mismatch')
      expect(await request('PUT', route, { ...body, queue: [] }, mobile), 400)
      expect(await request('PUT', route, body, chief), 403)
      expect(await request('PUT', route, body, fresh), 403)
      const [firstUpload, secondUpload] = await Promise.all([
        request('PUT', route, body, mobile), request('PUT', route, body, mobile),
      ])
      const verified = expect(firstUpload, 200)
      assert.equal(verified.status, 'verified')
      assert.deepEqual(expect(secondUpload, 200), verified)
      // Simulate the response being lost after the transaction committed.
      assert.deepEqual(expect(await request('PUT', route, body, mobile), 200), verified)
      expect(await request('GET', '/sync/events/' + copy.eventId, undefined, mobile), 404)
      const changed = backup(signEvent({ ...copy, payload: { ...copy.payload, spec: { title: 'Другой оригинал', description: '' } } }))
      expect(await request('PUT', route, changed, mobile), 409, 'idempotency_mismatch')
      const stored = (await owner.query('SELECT ciphertext FROM private_device_backups WHERE id=$1', [copy.eventId])).rows[0]
      assert.equal(stored.ciphertext.includes(Buffer.from(body.originals[0])), false)
      await assert.rejects(db.query('UPDATE private_device_backups SET ciphertext=nonce'), { code: '42501' })
      expect(await request('GET', route, undefined, bearer(operator)), 403)
      expect(await request('GET', '/sync/private-backups', undefined, bearer(operator)), 403)
      expect(await request('GET', route, undefined, other), 403)
      assert.deepEqual(expect(await request('GET', '/sync/private-backups', undefined, fresh), 200).items, [verified])
      const neighbour = randomUUID()
      const neighbourKeys = keys()
      expect(await request('POST', '/devices',
        { organizationId: otherOrg, deviceId: neighbour, publicKey: publicKey(neighbourKeys) }, header({})), 201)
      expect(await request('POST', '/devices/' + neighbour + '/decision',
        { status: 'approved', reason: 'Синтетическое устройство другой организации' }, header(other)), 200)
      const foreign = bearer(expect(await androidRequest(await challenge(neighbour), otherPassword, 'chief',
        neighbourKeys, otherOrg, neighbour), 200).sessionToken)
      expect(await request('GET', route, undefined, foreign), 404)
      assert.deepEqual(expect(await request('GET', '/sync/private-backups', undefined, foreign), 200).items, [])

      const file = { fileId: randomUUID(), sizeBytes: 123, sha256: '1'.repeat(64), mediaType: 'application/octet-stream', required: true }
      const incomplete = { ...body, files: [file] }
      const incompleteRoute = '/sync/private-backups/' + randomUUID()
      const staged = expect(await request('PUT', incompleteRoute,
        { ...incomplete, manifestSha256: manifestHash(incomplete).toString('hex') }, mobile), 200)
      assert.equal(staged.status, 'pending_files')
      expect(await request('GET', incompleteRoute, undefined, fresh), 409, 'file_required')

      const recovered = expect(await request('GET', route, undefined, fresh), 200)
      assert.deepEqual(recovered.events, [copy])
      assert.deepEqual(recovered.originals, body.originals)
      assert.equal(recovered.manifestSha256, body.manifestSha256)
      const deliveryHeader = (token: string, destination: typeof pair, raw: string) => ({
        ...bearer('restored-delivery.' + token), 'content-type': 'application/json',
        'x-restored-device-proof': sign('sha256', Buffer.from(['mf-restore-v1', token, JSON.parse(raw).eventId, hashSecret(raw).toString('hex')].join('\0')), destination.privateKey).toString('base64'),
      })
      const send = (original: string, headers: Record<string, string>) =>
        app.inject({ method: 'POST', url: path('/sync/events'), payload: original, headers })
      const delivery = deliveryHeader(recovered.deliveryTicket, pair, recovered.originals[0])
      expect(await request('GET', route, undefined, delivery), 401)
      expect(await request('GET', '/sync/regular', undefined, delivery), 401)
      expect(await send(recovered.originals[0], deliveryHeader(recovered.deliveryTicket, deviceKey, recovered.originals[0])), 403)
      expect(await send(JSON.stringify(copy), deliveryHeader(recovered.deliveryTicket, pair, JSON.stringify(copy))), 403)
      expect(await send(recovered.originals[0], delivery), 202)
      assert.equal(expect(await send(recovered.originals[0], delivery), 200).processingStatus, 'applied')
      assert.equal(expect(await send(recovered.originals[0], delivery), 200).processingStatus, 'applied')
      assert.equal((await owner.query('SELECT original FROM server_events WHERE event_id=$1', [copy.eventId])).rows[0].original,
        recovered.originals[0])

      const plan = { source: { type: 'experimental' as const }, route: { mixing: false } }
      const planned = signEvent({ ...copy, eventId: randomUUID(), envelopeVersion: 3, payload: {
        ...copy.payload, draftId: randomUUID(), spec: { ...copy.payload.spec, orderPlan: plan },
      } })
      const plannedArchive = backup(planned)
      const plannedBackup = '/sync/private-backups/' + planned.eventId
      const v3 = { ...fresh, 'x-mf-draft-plan': '3' }
      assert.equal(expect(await request('GET', '/sync/compatibility?clientVersion=c2.1.5', undefined, mobile), 200).envelopeVersions.at(-1), 3)
      expect(await submit({ ...planned, envelopeVersion: 1 }), 426, 'incompatible_version')
      expect(await submit({ ...planned, payload: { ...planned.payload, spec: {
        ...planned.payload.spec, orderPlan: { ...plan, route: { mixing: true } },
      } } }), 403, 'invalid_offline_proof')
      assert.equal(expect(await request('PUT', plannedBackup, plannedArchive, mobile), 200).status, 'verified')
      expect(await request('GET', plannedBackup, undefined, fresh), 426, 'incompatible_version')
      const fromBackup = expect(await request('GET', plannedBackup, undefined, v3), 200)
      assert.deepEqual(fromBackup.originals, plannedArchive.originals)
      const retryV3 = deliveryHeader(fromBackup.deliveryTicket, pair, fromBackup.originals[0])
      expect(await send(fromBackup.originals[0], retryV3), 202)
      assert.equal(expect(await send(fromBackup.originals[0], retryV3), 200).processingStatus, 'applied')
      const planPath = '/production-orders/drafts/' + planned.payload.draftId
      expect(await request('GET', planPath, undefined, bearer(operator)), 403)
      expect(await request('GET', planPath, undefined, fresh), 426, 'incompatible_version')
      assert.deepEqual(expect(await request('GET', planPath, undefined, v3), 200).spec.orderPlan, plan)
      expect(await request('GET', '/sync/snapshot', undefined, fresh), 426, 'incompatible_version')
      assert.equal(expect(await request('GET', '/sync/snapshot', undefined, v3), 200)
        .regular.changes.find((row: { id: string }) => row.id === planned.payload.draftId).data.spec.orderPlan.route.mixing, false)
      assert.equal((await owner.query('SELECT original FROM server_events WHERE event_id=$1', [planned.eventId])).rows[0].original,
        plannedArchive.originals[0])

      await owner.query("UPDATE app_installation SET sync_epoch=gen_random_uuid()")
      const rotated = await buildApp({ ...appOptions, environment: 'test' })
      try {
        expect(await rotated.inject({ method: 'GET', url: path('/sync/regular?cursor=' + regular.cursor), headers: mobile }),
          409, 'snapshot_required')
        assert.deepEqual(expect(await rotated.inject({ method: 'GET', url: path(route), headers: fresh }), 200).originals,
          body.originals)
      } finally {
        await rotated.close()
        await owner.query("UPDATE app_installation SET sync_epoch=$1", [installation.rows[0].sync_epoch])
      }

      const otherInstanceId = randomUUID()
      await owner.query("UPDATE app_installation SET environment='production',id=$1", [otherInstanceId])
      const production = await buildApp({ ...appOptions, environment: 'production' })
      try {
        expect(await production.inject({ method: 'GET', url: path(route), headers: fresh }), 503, 'checksum_mismatch')
        expect(await production.inject({ method: 'POST', url: path('/sync/events'), payload: recovered.originals[0], headers: delivery }),
          403, 'permission_denied')
      } finally {
        await production.close()
        await owner.query("UPDATE app_installation SET environment='test',id=$1", [permit.instanceId])
      }
      const held = event(0, 'Копия до отзыва исходного устройства')
      const heldCopy = signEvent({ ...held, payload: { ...held.payload, draftId: randomUUID() } })
      const heldPath = '/sync/private-backups/' + heldCopy.eventId
      expect(await request('PUT', heldPath, backup(heldCopy), mobile), 200)
      restoredAfterRevoke = async () => {
        const recovered = expect(await request('GET', heldPath, undefined, fresh), 200)
        return send(recovered.originals[0], deliveryHeader(recovered.deliveryTicket, pair, recovered.originals[0]))
      }
    })

    oldDelivery = bearer('draft-delivery.' + permit.signedPermit)
    expect(await request('GET', draftPath, undefined, oldDelivery), 401)
    expect(await request('GET', '/sync/regular', undefined, oldDelivery), 401)
    assert.deepEqual(expect(await readEvent(first.eventId, oldDelivery), 200), replay)
    expect(await readEvent(webHeaders['idempotency-key'], oldDelivery), 404)

    const longSource = event(0, 'Полный лимит UTF-8 💡')
    const large = signEvent({ ...longSource, payload: { ...longSource.payload, draftId: randomUUID(),
      spec: { ...longSource.payload.spec, description: '\u0001'.repeat(4000) } } })
    expect(await submit(large), 202)
    assert.equal(expect(await submit(large), 200).processingStatus, 'applied')

    const { signedPermit: _signature, ...oldClaims } = permit
    const issuedAt = new Date(Date.now() - 90_000_000).toISOString()
    const expiresAt = new Date(Date.parse(issuedAt) + 86_400_000).toISOString()
    const encoded = Buffer.from(JSON.stringify({ ...oldClaims, issuedAt, expiresAt })).toString('base64url')
    const signature = createHmac('sha256', appOptions.signingSecret)
      .update(`${permit.instanceId}:draft-permit:${encoded}`).digest('base64url')
    const delayed = event(0, 'Достоверная поздняя доставка')
    const delayedSigned = signEvent({ ...delayed, occurredAt: issuedAt,
      payload: { ...delayed.payload, draftId: randomUUID() },
      offlineProof: { ...delayed.offlineProof!, signedPermit: encoded + '.' + signature } })
    expect(await submit(delayedSigned), 202)
    assert.equal(expect(await submit(delayedSigned), 200).processingStatus, 'applied')

    await owner.query('UPDATE employees SET blocked_at=clock_timestamp() WHERE id=$1', [authorId])
    try {
      const blocked = event(3, 'Ранее записанный черновик')
      expect(await request('GET', '/sync/critical', undefined, mobile), 403, 'account_blocked')
      assert.equal(expect(await submit(blocked, oldDelivery), 202).processingStatus, 'received')
      assert.equal(expect(await submit(blocked, oldDelivery), 200).reasonCode, 'account_blocked')
    } finally {
      await owner.query('UPDATE employees SET blocked_at=NULL WHERE id=$1', [authorId])
    }
    expect(await request('GET', '/sync/critical?cursor=' + critical.cursor, undefined, mobile), 409, 'snapshot_required')
    const renewed = expect(await request('POST', '/auth/offline-permit', { bootMarker }, header(mobile)), 200)
    oldDelivery = bearer('draft-delivery.' + renewed.signedPermit)
    const held = event(3, 'Оригинал до отзыва устройства')
    heldOriginal = signEvent({ ...held, occurredAt: renewed.issuedAt,
      offlineProof: { ...held.offlineProof!, signedPermit: renewed.signedPermit, anchorId: renewed.permitId } })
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
    const unblocked = expect(await request('PATCH', `/employees/${operatorId}`, { blocked: false }, header(chief)), 200)
    assert.equal(unblocked.blocked, false)
    expect(await request('GET', '/me', undefined, bearer(active.sessionToken)), 401)
    const unlocked = expect(await androidRequest(await challenge(), 'Synthetic-Changed-Again'), 200)
    expect(await request('GET', '/me', undefined, bearer(unlocked.sessionToken)), 200)
    expect(await request('GET', '/me', undefined, bearer(androidChief)), 200)
    const beforeRevoke = await challenge()
    const revoked = expect(await request('POST', `/devices/${deviceId}/decision`, { status: 'revoked', reason: 'Синтетическая утрата устройства' }, header(chief)), 200)
    assert.equal(revoked.approvalEpoch, 2)
    expect(await request('POST', '/sync/events', heldOriginal, oldDelivery), 403, 'device_not_approved')
    expect(await restoredAfterRevoke(), 202)
    const review = expect(await restoredAfterRevoke(), 200)
    assert.equal(review.processingStatus, 'conflict')
    assert.ok(['device_not_approved', 'permission_denied'].includes(review.reasonCode))
    expect(await request('GET', '/me', undefined, bearer(androidChief)), 401)
    expect(await request('POST', `/devices/${deviceId}/challenge`, {}), 403, 'device_not_approved')
    const reapproved = expect(await request('POST', `/devices/${deviceId}/decision`, { status: 'approved', reason: 'Устройство найдено' }, header(chief)), 200)
    assert.equal(reapproved.approvalEpoch, 3)
    assert.equal(expect(await request('POST', '/sync/events', heldOriginal, oldDelivery), 202).processingStatus, 'received')
    assert.equal(expect(await request('POST', '/sync/events', heldOriginal, oldDelivery), 200).reasonCode, 'device_not_approved')
    expect(await androidRequest(beforeRevoke, 'Chief-Locally-Set', 'chief'), 403)
    expect(await request('GET', '/me', undefined, bearer(androidChief)), 401)
    const fresh = expect(await androidRequest(await challenge(), 'Chief-Locally-Set', 'chief'), 200)
    expect(await request('POST', '/auth/logout', {}, bearer(fresh.sessionToken)), 204)
    expect(await request('GET', '/me', undefined, bearer(fresh.sessionToken)), 401)
    expect(await request('POST', '/auth/logout', undefined, chief), 204)
    expect(await request('GET', '/employees', undefined, chief), 401)
    expect(await request('POST', '/auth/offline-permit', {}, chief), 401)
  })

  await t.test('security audit and rate limiting', async () => {
    const audit = await owner.query('SELECT action,detail,reason FROM security_audit WHERE org_id=$1', [organizationId])
    const actions = audit.rows.map(row => row.action)
    for (const action of ['chief_bootstrapped', 'login', 'login_denied', 'employee_created', 'employee_updated',
      'password_changed', 'password_reset', 'device_registered', 'device_approved', 'device_revoked', 'logout',
      'draft_event_received', 'draft_event_applied', 'draft_event_conflict', 'draft_event_variant']) {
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

  await t.test('server recovers pending and dependency work without another client POST', async () => {
    const session = webSession(await browserLogin(organizationId, 'chief', 'Chief-Locally-Set'))
    const authorId = expect(await request('GET', '/me', undefined, session), 200).employee.employeeId
    const draftId = randomUUID()
    const first: DraftEvent = { envelopeVersion: 1, type: 'draft_saved', eventId: randomUUID(), authorId,
      occurredAt: new Date().toISOString(), dependencies: [], files: [],
      payload: { draftId, baseRevision: 0, spec: { title: 'Первая версия', description: '' } } }
    const second: DraftEvent = { ...first, eventId: randomUUID(), dependencies: [first.eventId],
      payload: { ...first.payload, baseRevision: 1, spec: { title: 'После зависимости', description: '' } } }
    expect(await request('POST', '/sync/events', second, session), 202)
    assert.equal(expect(await request('POST', '/sync/events', second, session), 200).processingStatus, 'waiting_dependency')
    expect(await request('POST', '/sync/events', first, session), 202)

    const restarted = await buildApp({ ...appOptions, environment: 'test' })
    try {
      await restarted.listen({ port: 0, host: '127.0.0.1' })
      let processingStatus = 'waiting_dependency'
      for (let i = 0; i < 100 && processingStatus !== 'applied'; i++) {
        processingStatus = expect(await request('GET', '/sync/events/' + second.eventId, undefined, session), 200).processingStatus
        if (processingStatus !== 'applied') await delay(100)
      }
      assert.equal(processingStatus, 'applied')
      assert.equal(expect(await request('GET', '/production-orders/drafts/' + draftId, undefined, session), 200).revision, 2)
    } finally {
      await restarted.close()
    }
  })

  await t.test('all roles on a shared device, workshop changes and rejected enrollment', async rolesTest => {
    const session = webSession(await browserLogin(organizationId, 'chief', 'Chief-Locally-Set', browserOrigin, '192.0.2.4'))
    const replacementWorkshop = expect(await request('GET', '/workshops', undefined, session), 200)
      .find((row: { workshopId: string }) => row.workshopId !== workshopId).workshopId
    const rejectedId = randomUUID()
    const rejectedDevice = { organizationId, deviceId: rejectedId, publicKey: publicKey(keys()) }
    assert.equal(expect(await request('POST', '/devices', rejectedDevice, header({})), 201).status, 'pending')
    const denial = { status: 'revoked', reason: 'Отклонён тестовый запрос регистрации' }
    expect(await request('POST', `/devices/${rejectedId}/decision`, denial, header({})), 401)
    assert.equal(expect(await request('POST', `/devices/${rejectedId}/decision`, denial, header(session)), 200).status, 'revoked')
    expect(await request('POST', `/devices/${rejectedId}/challenge`, {}), 403, 'device_not_approved')
    assert.equal(expect(await request('POST', '/devices', rejectedDevice, header({})), 201).status, 'revoked')

    for (const role of roles.filter(value => value !== 'chief')) {
      const password = 'Synthetic-Role-' + role
      const initial = expect(await request('POST', '/employees', {
        login: `test-${role}`, name: `Test ${role}`, temporaryPassword: password, role, workshopIds: [workshopId],
      }, header(session)), 201)
      const webLogin = await browserLogin(organizationId, `test-${role}`, password, browserOrigin, '192.0.2.4')
      if (['warehouse', 'qa', 'technologist'].includes(role)) {
        assert.equal(expect(webLogin, 200).role, role)
        expect(await request('GET', '/employees', undefined, webSession(webLogin)), 403)
      } else expect(webLogin, 403, 'permission_denied')
      const temporary = expect(await androidRequest(await challenge(deviceId, '192.0.2.4'), password, `test-${role}`,
        deviceKey, organizationId, deviceId, '192.0.2.4'), 200)
      assert.equal(temporary.status, 'password_change_required')
      const active = expect(await request('POST', '/auth/password', { newPassword: password + '-Changed' },
        bearer(temporary.sessionToken), '192.0.2.4'), 200)
      const mobile = bearer(active.sessionToken)
      const profile = expect(await request('GET', '/me', undefined, mobile), 200).employee
      assert.deepEqual([profile.employeeId, profile.role, profile.workshopIds], [initial.employeeId, role, [workshopId]])
      expect(await request('POST', `/devices/${rejectedId}/decision`, denial, header(mobile)), 403, 'permission_denied')
      const item = { itemId: randomUUID(), sku: ' TEST-RAW ', name: 'Синтетическое сырьё', kind: 'raw', unit: 'г' }
      if (role === 'warehouse') {
        assert.equal((await owner.query("SELECT count(*)::int AS orders FROM production_orders")).rows[0].orders, 0)
        const once = header(mobile)
        const [first, duplicate] = await Promise.all([
          request('POST', '/items', item, once),
          request('POST', '/items', item, once),
        ])
        const published = expect(first, 201)
        assert.deepEqual(published, { ...item, sku: item.sku.trim() })
        assert.deepEqual(expect(duplicate, 201), published)
        assert.deepEqual(expect(await request('POST', '/items', item, header(mobile)), 201), published)
        expect(await request('POST', '/items', { ...item, unit: 'кг' }, once), 409, 'idempotency_mismatch')
        expect(await request('POST', '/items', { ...item, sku: 'test-raw', itemId: randomUUID() }, header(mobile)), 409, 'item_conflict')
        expect(await request('POST', '/items', { ...item, kind: 'finished' }, header(mobile)), 400)
        assert.deepEqual(expect(await request('GET', '/items', undefined, session), 200).items, [published])
        assert.deepEqual(expect(await request('GET', '/items', undefined, mobile), 200).items, [published])
        const otherSession = webSession(await browserLogin(otherOrg, 'chief', otherPassword, browserOrigin, '192.0.2.5'))
        assert.deepEqual(expect(await request('GET', '/items', undefined, otherSession), 200).items, [])
        const stored = (await owner.query('SELECT org_id, id, sku, created_by FROM items')).rows
        assert.deepEqual(stored, [{ org_id: organizationId, id: item.itemId, sku: published.sku, created_by: initial.employeeId }])
        assert.equal((await owner.query("SELECT count(*)::int AS count FROM security_audit WHERE action='warehouse_item_created'")).rows[0].count, 1)
        await assert.rejects(db.query('UPDATE items SET unit=\'кг\''), { code: '42501' })
        await rolesTest.test('independent inbound receipts, physical actions, stock and site scope', async () => {
          const addLocation = (workshopId: string, code: string) =>
            request('POST', '/inventory/locations', { workshopId, code }, header(session))
          const store = expect(await addLocation(workshopId, 'Синтетический склад'), 201).locationId
          const outside = expect(await addLocation(replacementWorkshop, 'Другой участок'), 201).locationId
          expect(await addLocation(otherWorkshop, 'Чужой участок'), 404)
          expect(await request('POST', '/inventory/locations', { workshopId, code: 'Несогласованное место' }, header(mobile)), 403)
          assert.deepEqual(expect(await request('GET', '/inventory/snapshot', undefined, mobile), 200).locations.map(
            (location: { locationId: string }) => location.locationId), [store])
          const retiredRoomPath = `/inventory/workshops/${workshopId}/room`
          expect(await request('GET', retiredRoomPath, undefined, session), 404)
          expect(await request('PUT', retiredRoomPath, { locationId: store }, header(session)), 404)
          const permit = expect(await request('POST', '/auth/offline-permit', { bootMarker: '42' }, header(mobile)), 200)
          assert.equal(permit.scopes.includes('inventory.inbound'), true)
          const date = new Date(Date.parse(permit.issuedAt) - 60000).toISOString()
          const unit = (code: string, quantity: string) => ({ handlingUnitId: randomUUID(), code, kind: 'Пакет', quantity })
          const newReceipt = () => ({ positionId: randomUUID(), lotId: randomUUID(), itemId: item.itemId,
            inputCheckRequired: true, lotNumber: 'Партия A', manufacturer: 'Синтетический производитель',
            supplier: 'Синтетический поставщик', arrivedAt: date, locationId: store,
            quantity: '2.5', packaging: [unit('A1', '1'), unit('A2', '1.5')] })
          const signed = (payload: Extract<Event, { type: 'inventory_inbound' }>['payload'], actionId: string = randomUUID()) => {
            const event: Event = { envelopeVersion: 1, eventId: randomUUID(), type: 'inventory_inbound',
              authorId: initial.employeeId, deviceId, occurredAt: permit.issuedAt, files: [], dependencies: [],
              physicalActionId: actionId, offlineProof: { signedPermit: permit.signedPermit, anchorId: permit.permitId,
                bootMarker: '42', elapsedMillis: 0 }, payload }
            return { ...event, deviceSignature: sign('sha256', signedEventFields(event), deviceKey.privateKey).toString('base64') }
          }
          const post = (event: ReturnType<typeof signed>, headers: Record<string, string> = mobile) =>
            request('POST', '/sync/events', event, headers)
          const deliver = async (event: ReturnType<typeof signed>, status: string, reason?: string,
            headers = mobile) => {
            assert.equal(expect(await post(event, headers), 202).processingStatus, 'received')
            const result = expect(await post(event, headers), 200)
            assert.equal(result.processingStatus, status)
            assert.equal(result.reasonCode, reason)
          }
          const input = newReceipt()
          const event = signed(input)
          expect(await post(event, session), 403)
          expect(await post({ ...event, payload: { ...input, inputCheckRequired: false } }), 403, 'invalid_offline_proof')
          const backupQueue = [{ eventId: event.eventId, state: 'pending' }]
          const archive = { sourceDeviceId: deviceId, originals: [JSON.stringify(event)], queue: backupQueue, files: [] }
          const verified = expect(await request('PUT', '/sync/private-backups/' + event.eventId,
            { ...archive, events: [event], manifestSha256: manifestHash(archive).toString('hex') }, mobile), 200)
          assert.equal(verified.status, 'verified')
          const narrow = bearer('draft-delivery.' + permit.signedPermit)
          const sameAction = signed(input, event.physicalActionId)
          await Promise.all([
            deliver(event, 'applied', undefined, narrow),
            deliver(sameAction, 'applied'),
          ])
          assert.equal(expect(await post(event), 200).processingStatus, 'applied')
          assert.equal(expect(await request('GET', '/sync/events/' + event.eventId, undefined, mobile), 200).processingStatus, 'applied')
          await deliver(signed({ ...input, inputCheckRequired: false }, event.physicalActionId), 'conflict', 'physical_action_mismatch')
          expect(await post({ ...signed({ ...input, quantity: '4' }), eventId: event.eventId }), 403, 'invalid_offline_proof')
          const variant = { ...event, payload: { ...input, quantity: '4' } }
          variant.deviceSignature = sign('sha256', signedEventFields(variant), deviceKey.privateKey).toString('base64')
          expect(await post(variant), 409, 'idempotency_mismatch')
          await deliver(signed({ ...newReceipt(), locationId: outside }), 'conflict', 'permission_denied')
          await deliver(signed({ ...newReceipt(), quantity: '11' }), 'conflict', 'invalid_quantity_or_date')
          await deliver(signed({ ...newReceipt(), lotNumber: 'Конфликт упаковок', packaging: [unit('A1', '2.5')] }),
            'conflict', 'inventory_conflict')
          await deliver(signed({ ...newReceipt(), inputCheckRequired: false, packaging: [unit('A3', '2.5')] }), 'applied')
          const pendingOnRestart = signed({ ...newReceipt(), lotNumber: 'Партия Б', inputCheckRequired: false,
            packaging: [unit('B1', '2.5')] })
          assert.equal(expect(await post(pendingOnRestart), 202).processingStatus, 'received')
          const restarted = await buildApp({ ...appOptions, environment: 'test' })
          try {
            await restarted.listen({ port: 0, host: '127.0.0.1' })
            for (let attempt = 0; attempt < 40; attempt++) {
              const row = (await owner.query('SELECT status FROM event_processing WHERE event_id=$1', [pendingOnRestart.eventId])).rows[0]
              if (row.status === 'applied') break
              await delay(125)
            }
            assert.equal((await owner.query('SELECT status FROM event_processing WHERE event_id=$1', [pendingOnRestart.eventId])).rows[0].status, 'applied')
          } finally {
            await restarted.close()
          }
          await deliver(signed({ ...newReceipt(), lotNumber: 'Партия В', inputCheckRequired: false,
            originalExpiresAt: '2000-01-01T00:00:00Z', packaging: [unit('C1', '2.5')] }), 'applied')
          const results = expect(await request('GET', '/inventory', undefined, mobile), 200)
          assert.deepEqual(results.map((row: { packageCode: string; physicalQuantity: string; availableQuantity: string;
            reservedQuantity: string; qualityState: string }) =>
            [row.packageCode, row.physicalQuantity, row.availableQuantity, row.reservedQuantity, row.qualityState]), [
            ['A1', '1', '0', '0', 'unknown'], ['A2', '1.5', '0', '0', 'unknown'], ['A3', '2.5', '0', '0', 'unknown'],
            ['B1', '2.5', '0', '0', 'unknown'], ['C1', '2.5', '0', '0', 'restricted'],
          ])
          assert.equal(results.filter((row: { lotId: string }) => row.lotId === input.lotId).length, 3)
          assert.deepEqual(expect(await request('GET', '/inventory?locationId=' + outside, undefined, mobile), 200), [])
          assert.deepEqual(expect(await request('GET', '/inventory', undefined, otherSession), 200), [])
          const facts = (await owner.query(`SELECT (SELECT count(*)::int FROM lots) AS lots,
            (SELECT count(*)::int FROM stock_movements) AS movements,
            (SELECT SUM(physical_quantity)::text FROM stock_positions) AS physical,
            (SELECT count(*)::int FROM physical_actions) AS actions,
            (SELECT count(*)::int FROM event_variants WHERE event_id=$1) AS variants`, [event.eventId])).rows[0]
          assert.deepEqual(facts, { lots: 3, movements: 5, physical: '10.0', actions: 4, variants: 1 })
          const journal = expect(await request('GET', '/inventory/snapshot', undefined, session), 200).movements
          assert.equal(journal.length, 5)
          assert.ok(journal.every((row: { authorId: string }) => row.authorId === initial.employeeId))

          const delayed = signed({ ...newReceipt(), lotNumber: 'Позднее поступление', packaging: [unit('D1', '2.5')] })
          expect(await post(delayed), 202)
          expect(await request('PATCH', `/employees/${initial.employeeId}`, { workshopIds: [] }, header(session)), 200)
          assert.equal(expect(await post(delayed, narrow), 200).reasonCode, 'permission_denied')
          assert.equal((await owner.query('SELECT count(*)::int AS count FROM stock_movements')).rows[0].count, 5)
          assert.deepEqual(expect(await request('GET', '/inventory', undefined, mobile), 200), [])
          assert.equal((await owner.query(`SELECT draft_id FROM server_events WHERE event_id=$1`, [event.eventId])).rows[0].draft_id, null)
        })
        expect(await request('PATCH', `/employees/${initial.employeeId}`, { workshopIds: [] }, header(session)), 200)
        expect(await request('POST', '/items', { ...item, itemId: randomUUID() }, header(mobile)), 403)
      } else {
        expect(await request('POST', '/items', item, header(mobile)), 403, 'permission_denied')
        expect(await request('GET', '/items', undefined, mobile), ['technologist', 'qa'].includes(role) ? 200 : 403)
      }
      const changed = { workshopIds: [replacementWorkshop] }
      expect(await request('PATCH', `/employees/${initial.employeeId}`, changed, header(session)), 200)
      assert.deepEqual(expect(await request('GET', '/me', undefined, mobile), 200).employee.workshopIds, changed.workshopIds)
      expect(await request('POST', '/auth/logout', {}, mobile), 204)
    }
  })

  await t.test('incoming quality versions, signed receipt chronology, disposition and access', async () => {
    const address = '192.0.2.52'
    const loginWeb = async (role: string) =>
      webSession(await browserLogin(organizationId, 'test-' + role, 'Synthetic-Role-' + role + '-Changed', browserOrigin, address))
    const qa = await loginWeb('qa')
    const warehouse = await loginWeb('warehouse')
    const chiefWeb = webSession(await browserLogin(organizationId, 'chief', 'Chief-Locally-Set', browserOrigin, address))
    const otherChief = webSession(await browserLogin(otherOrg, 'chief', otherPassword, browserOrigin, address))
    const qaMobile = bearer(expect(await androidRequest(await challenge(deviceId, address), 'Synthetic-Role-qa-Changed',
      'test-qa', deviceKey, organizationId, deviceId, address), 200).sessionToken)
    const whMobile = bearer(expect(await androidRequest(await challenge(deviceId, address), 'Synthetic-Role-warehouse-Changed',
      'test-warehouse', deviceKey, organizationId, deviceId, address), 200).sessionToken)
    const whId = expect(await request('GET', '/me', undefined, whMobile), 200).employee.employeeId
    const location = expect(await request('GET', '/inventory/snapshot', undefined, warehouse), 200).locations[0].locationId
    const itemId = randomUUID()
    expect(await request('POST', '/items', { itemId, sku: 'QA-C213', name: 'Синтетический материал',
      kind: 'material', unit: 'шт.' }, header(whMobile)), 201)
    const versionPath = '/incoming-quality/items/' + itemId + '/versions'
    const queue = '/incoming-quality/cases'
    const version = { baseRevision: 0, required: true, program: 'TEST-PROGRAM',
      criteria: [{ field: 'Признак', unit: 'категория', criterion: 'TEST-CRITERION', method: 'TEST-METHOD' }], reason: 'Синтетическая запись' }
    for (const session of [warehouse, whMobile, chiefWeb, otherChief]) {
      expect(await request('POST', versionPath, version, header(session)), 403)
    }
    for (const role of ['operator', 'technologist', 'supervisor']) {
      const mobile = bearer(expect(await androidRequest(await challenge(deviceId, address), 'Synthetic-Role-' + role + '-Changed',
        'test-' + role, deviceKey, organizationId, deviceId, address), 200).sessionToken)
      expect(await request('POST', versionPath, version, header(mobile)), 403)
      expect(await request('GET', queue, undefined, mobile), 403)
    }
    expect(await request('GET', '/employees', undefined, qa), 403)
    expect(await request('GET', '/production-orders/tech-cards', undefined, qa), 403)

    const inbound = (name: string, extra: object = {}) => ({ itemId, positionId: randomUUID(), lotId: randomUUID(),
      locationId: location, lotNumber: name, supplier: 'TEST-SUPPLIER', quantity: '2.5',
      packaging: [{ handlingUnitId: randomUUID(), code: 'QC-' + name, kind: 'Пакет', quantity: '2.5' }], ...extra })
    const stock = async (input: ReturnType<typeof inbound>) =>
      expect(await request('GET', '/inventory?lotId=' + input.lotId, undefined, warehouse), 200)[0]
    const webArrival = async (input: ReturnType<typeof inbound>, session = warehouse, id = randomUUID()) => {
      assert.equal(expect(await request('POST', '/inventory/receipts', input, header(session, id)), 200).processingStatus, 'applied')
      return id
    }

    const ordinary = inbound('обычная', { supplierCharacteristics: [{ name: 'Факт без значения' }] })
    expect(await request('POST', '/inventory/receipts', ordinary, header(qa)), 403)
    expect(await request('POST', '/inventory/receipts', { ...ordinary, inputCheckRequired: false }, header(warehouse)), 400)
    const ordinaryId = await webArrival(ordinary)
    await webArrival(ordinary, warehouse, ordinaryId)
    assert.equal((await stock(ordinary)).availableQuantity, '2.5')
    assert.equal(expect(await request('GET', queue + '/' + ordinaryId, undefined, qa), 200).state, 'not_required')
    const beforePermit = expect(await request('POST', '/auth/offline-permit', { bootMarker: '42' }, header(whMobile)), 200)
    assert.ok(beforePermit.scopes.includes('inventory.inbound.v2'))
    await delay(5)
    const [first, competing] = await Promise.all([request('POST', versionPath, version, header(qa)),
      request('POST', versionPath, { ...version, reason: 'Конкурентное изменение' }, header(qaMobile))])
    const accepted = [first, competing].find(row => row.statusCode === 201)!
    assert.ok(accepted)
    const initial = accepted.json()
    expect([first, competing].find(row => row !== accepted)!, 409, 'version_stale')
    const duringPermit = expect(await request('POST', '/auth/offline-permit', { bootMarker: '42' }, header(whMobile)), 200)

    const offline = (input: ReturnType<typeof inbound>, permit: typeof beforePermit, elapsedMillis: number, anchorUncertaintyMillis = 1) => {
      const occurredAt = new Date(Date.parse(permit.issuedAt) + elapsedMillis).toISOString()
      const entry: Event = { envelopeVersion: 2, eventId: randomUUID(), type: 'inventory_inbound', occurredAt,
        authorId: whId, deviceId, physicalActionId: randomUUID(), files: [], dependencies: [],
        offlineProof: { signedPermit: permit.signedPermit, anchorId: permit.permitId, bootMarker: '42', elapsedMillis },
        payload: { ...input, arrivedAt: occurredAt, arrivalAtCapture: true, anchorUncertaintyMillis } }
      return { ...entry, deviceSignature: sign('sha256', signedEventFields(entry), deviceKey.privateKey).toString('base64') }
    }
    const deliver = async (event: ReturnType<typeof offline>, status = 'applied') => {
      const original = JSON.stringify(event, null, 2)
      const submit = () => app.inject({ method: 'POST', url: path('/sync/events'), payload: original,
        headers: { ...whMobile, 'content-type': 'application/json' } })
      assert.equal(expect(await submit(), 202).processingStatus, 'received')
      const result = expect(await submit(), 200)
      assert.equal(result.processingStatus, status)
      assert.deepEqual(expect(await submit(), 200), result)
      assert.equal((await owner.query('SELECT original FROM server_events WHERE event_id=$1', [event.eventId])).rows[0].original, original)
      return result
    }

    const pending = inbound('обязательная')
    const caseId = await webArrival(pending)
    assert.equal((await stock(pending)).qualityReason, 'incoming_pending')
    assert.equal((await stock(pending)).availableQuantity, '0')
    expect(await request('GET', queue + '/' + caseId, undefined, otherChief), 404)
    expect(await request('GET', queue + '/' + caseId, undefined, warehouse), 403)
    const qaDetails = expect(await request('GET', queue + '/' + caseId, undefined, qa), 200)
    assert.equal(qaDetails.versionId, initial.versionId)

    const fileId = randomUUID()
    const filePath = queue + '/' + caseId + '/files/' + fileId
    const bytes = Buffer.from('синтетический документ')
    const manifest = { name: 'test.txt', mediaType: 'text/plain', sizeBytes: bytes.length, sha256: hashSecret(bytes.toString()).toString('hex') }
    expect(await request('PUT', filePath, manifest, warehouse), 200)
    expect(await request('POST', filePath + '/verify', {}, warehouse), 409, 'file_required')
    expect(await request('GET', filePath + '/parts/0', undefined, qa), 404)
    const part = { base64: bytes.toString('base64') }
    expect(await request('PUT', filePath + '/parts/0', part, warehouse), 200)
    expect(await request('PUT', filePath + '/parts/0', part, warehouse), 200)
    assert.ok(expect(await request('POST', filePath + '/verify', {}, warehouse), 200).verifiedAt)
    assert.deepEqual(expect(await request('GET', filePath + '/parts/0', undefined, qa), 200), part)
    expect(await request('GET', filePath + '/parts/0', undefined, otherChief), 404)

    const reportPath = queue + '/' + caseId + '/reports'
    const report = { number: 'SYNTHETIC-NEGATIVE', inspectedOn: new Date().toISOString().slice(0, 10), expectedAttempt: 0,
      observations: [{ field: 'Признак', value: 'Несоответствие', observedAt: new Date().toISOString() }],
      results: [{ field: 'Признак', result: 'does_not_conform' }], conclusion: 'negative', reason: 'Тестовое наблюдение', fileIds: [fileId] }
    expect(await request('POST', reportPath, report, header(warehouse)), 403)
    expect(await request('POST', reportPath, report, header(chiefWeb)), 403)
    const reportKey = header(qa)
    const rejected = expect(await request('POST', reportPath, report, reportKey), 201)
    assert.deepEqual(expect(await request('POST', reportPath, report, reportKey), 201), rejected)
    assert.deepEqual([(await stock(pending)).physicalQuantity, (await stock(pending)).availableQuantity], ['2.5', '0'])
    const removal = expect(await request('POST', versionPath,
      { baseRevision: 1, required: false, criteria: [], reason: 'Тестовое исключение' }, header(qa)), 201)
    assert.equal(removal.required, false)
    assert.equal((await stock(pending)).qualityReason, 'incoming_negative')
    assert.equal((await stock(ordinary)).availableQuantity, '2.5')
    const anotherPackage = inbound(pending.lotNumber, { lotId: pending.lotId, packaging: [
      { handlingUnitId: randomUUID(), code: 'QC-later-same-lot', kind: 'Пакет', quantity: '2.5' },
    ] })
    await webArrival(anotherPackage)
    const laterStock = async () => expect(await request('GET', '/inventory?lotId=' + pending.lotId, undefined, warehouse), 200)
      .find((row: { positionId: string }) => row.positionId === anotherPackage.positionId)
    assert.equal((await laterStock()).qualityReason, 'incoming_negative')

    const after = inbound('после-исключения')
    assert.equal(expect(await request('GET', queue + '/' + await webArrival(after), undefined, qa), 200).versionId, removal.versionId)
    assert.equal((await stock(after)).availableQuantity, '2.5')
    const delayedDuring = inbound('до-исключения')
    const beforeRemoval = offline(delayedDuring, duringPermit, 0)
    await deliver(beforeRemoval)
    assert.equal((await stock(delayedDuring)).qualityReason, 'incoming_pending')
    assert.equal(expect(await request('GET', queue + '/' + beforeRemoval.physicalActionId, undefined, qa), 200).versionId, initial.versionId)
    const delayedBefore = inbound('до-включения')
    await deliver(offline(delayedBefore, beforePermit, 0))
    assert.equal((await stock(delayedBefore)).availableQuantity, '2.5')
    const uncertain = inbound('пограничная')
    const uncertainEvent = offline(uncertain, beforePermit, Date.now() - Date.parse(beforePermit.issuedAt),
      Date.now() - Date.parse(beforePermit.issuedAt))
    await deliver(uncertainEvent)
    assert.equal((await stock(uncertain)).qualityReason, 'incoming_time_review')
    expect(await request('POST', queue + '/' + uncertainEvent.physicalActionId + '/review', {
      confirmedArrivedAt: uncertainEvent.occurredAt, reason: 'Проверена синтетическая запись поставщика',
    }, header(qa)), 201)
    assert.equal((await stock(uncertain)).availableQuantity, '2.5')
    const expired = inbound('истёк-допуск')
    assert.equal((await deliver(offline(expired, beforePermit, 86_400_000), 'conflict')).reasonCode, 'invalid_offline_proof')
    assert.equal(await stock(expired), undefined)

    const repeat = { ...report, number: 'SYNTHETIC-REPEAT', expectedAttempt: 1, conclusion: 'positive',
      observations: [{ ...report.observations[0], value: 'Соответствие' }], results: [{ field: 'Признак', result: 'conforms' }] }
    expect(await request('POST', reportPath, repeat, header(qa)), 400)
    expect(await request('POST', reportPath, { ...repeat, repeatProgram: 'TEST-REPEAT-PROGRAM' }, header(chiefWeb)), 403)
    await owner.query('INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,$3)', [organizationId, pending.positionId, 'isolation'])
    const retest = expect(await request('POST', reportPath,
      { ...repeat, conclusion: 'pending_decision', repeatProgram: 'TEST-REPEAT-PROGRAM' }, header(qa)), 201)
    assert.equal(expect(await request('GET', queue + '/' + caseId, undefined, qa), 200).state, 'awaiting_decision')
    assert.equal((await stock(pending)).availableQuantity, '0')
    expect(await request('POST', reportPath + '/' + retest.reportId + '/decision',
      { conclusion: 'positive', reason: 'Оформлено по результатам повторного контроля' }, header(chiefWeb)), 201)
    const isolated = expect(await request('GET', '/inventory?lotId=' + pending.lotId, undefined, warehouse), 200)
      .find((row: { positionId: string }) => row.positionId === pending.positionId)
    assert.equal(isolated.qualityReason, 'isolation')
    assert.equal(isolated.availableQuantity, '0')
    assert.equal((await laterStock()).availableQuantity, '2.5')
    const history = expect(await request('GET', queue + '/' + caseId, undefined, qa), 200)
    assert.deepEqual(history.reports.map((row: { number: string; versionId: string; conclusion: string }) =>
      [row.number, row.versionId, row.conclusion]), [
      ['SYNTHETIC-NEGATIVE', initial.versionId, 'negative'], ['SYNTHETIC-REPEAT', initial.versionId, 'positive'],
    ])
    assert.deepEqual(history.reports[0].fileIds, [fileId])
    await assert.rejects(db.query('UPDATE incoming_quality_versions SET required=false'), { code: '42501' })
    await assert.rejects(db.query('DELETE FROM quality_decisions'), { code: '42501' })

    const assignment = expect(await request('POST', '/incoming-quality/lots/' + ordinary.lotId + '/assign',
      { versionId: initial.versionId, reason: 'Проверка складского остатка' }, header(qa)), 201)
    assert.equal((await stock(ordinary)).availableQuantity, '0')
    await owner.query('INSERT INTO reservations (org_id,id,position_id,quantity,remaining) VALUES ($1,$2,$3,1,1)',
      [organizationId, randomUUID(), ordinary.positionId])
    expect(await request('POST', queue + '/' + assignment.caseId + '/reports',
      { ...repeat, number: 'SYNTHETIC-ASSIGNED', expectedAttempt: 0, fileIds: [] }, header(qa)), 201)
    assert.equal((await stock(ordinary)).availableQuantity, '1.5')
    assert.equal((await stock(ordinary)).reservedQuantity, '1')
    assert.equal(expect(await request('GET', queue + '/' + ordinaryId, undefined, qa), 200).versionId, null)
    const expiredLot = inbound('просроченная', { originalExpiresAt: '2000-01-01T00:00:00Z' })
    await webArrival(expiredLot)
    const expiryCheck = expect(await request('POST', '/incoming-quality/lots/' + expiredLot.lotId + '/assign',
      { versionId: initial.versionId, reason: 'Повторная проверка поступившей партии' }, header(qa)), 201)
    expect(await request('POST', queue + '/' + expiryCheck.caseId + '/reports',
      { ...repeat, number: 'SYNTHETIC-EXPIRY', expectedAttempt: 0, fileIds: [] }, header(qa)), 201)
    assert.equal((await stock(expiredLot)).qualityReason, 'expired')

    const foreignCase = (await owner.query(`SELECT c.id FROM incoming_quality_cases c JOIN quality_holds h
       ON (h.org_id,h.incoming_case_id)=(c.org_id,c.id) JOIN stock_positions p ON (p.org_id,p.id)=(h.org_id,h.position_id)
       JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id) WHERE l.workshop_id=$1 LIMIT 1`, [workshopId])).rows[0].id
    expect(await request('GET', queue + '/' + foreignCase, undefined, qa), 404)
    expect(await request('GET', queue + '/' + foreignCase + '/files', undefined, qaMobile), 404)
    const versions = expect(await request('GET', versionPath, undefined, qa), 200).versions
    assert.deepEqual(versions.map((row: { versionId: string }) => row.versionId), [removal.versionId, initial.versionId])
    assert.equal((await owner.query("SELECT count(*)::int AS orders FROM production_orders")).rows[0].orders, 0)
  })

  await t.test('explicit removal and duplicate private positions preserve originals', async () => {
    const session = webSession(await browserLogin(organizationId, 'chief', 'Chief-Locally-Set', browserOrigin, '192.0.2.6'))
    const draftPath = '/production-orders/drafts/' + randomUUID()
    const item = { itemId: randomUUID(), sku: 'PRIVATE', name: 'Пробная позиция', kind: 'finished', unit: 'шт.' }
    const spec = { title: '', description: '', proposedItems: [item] }
    const saved = expect(await request('PUT', draftPath, { baseRevision: 0, spec }, header(session)), 200)
    assert.deepEqual(saved.spec, spec)
    const duplicate = { ...spec, proposedItems: [item, { ...item, itemId: randomUUID(), sku: 'private' }] }
    const conflictKey = randomUUID()
    expect(await request('PUT', draftPath, { baseRevision: 1, spec: duplicate }, header(session, conflictKey)), 409, 'item_conflict')
    assert.equal((await owner.query('SELECT status FROM event_processing WHERE event_id=$1', [conflictKey])).rows[0].status, 'conflict')
    assert.deepEqual(expect(await request('GET', draftPath, undefined, session), 200), saved)
    const cleared = expect(await request('PUT', draftPath, { baseRevision: 1, spec: { ...spec, proposedItems: [] } }, header(session)), 200)
    assert.deepEqual(cleared.spec.proposedItems, [])
  })

  await t.test('immutable tech card versions, concurrent proposals, approval and withdrawal', async () => {
    const remote = '192.0.2.7'
    const session = webSession(await browserLogin(organizationId, 'chief', 'Chief-Locally-Set', browserOrigin, remote))
    const loginRole = async (role: string) => bearer(expect(await androidRequest(await challenge(deviceId, remote),
      'Synthetic-Role-' + role + '-Changed', 'test-' + role, deviceKey, organizationId, deviceId, remote), 200).sessionToken)
    const tech = await loginRole('technologist')
    const warehouse = await loginRole('warehouse')
    const foreign = webSession(await browserLogin(otherOrg, 'chief', otherPassword, browserOrigin, remote))
    const cardId = randomUUID()
    const root = '/production-orders/tech-cards'
    const versions = `${root}/${cardId}/versions`
    const requirements = { stageDependencies: [], applicability: { product: 'Синтетический учебный объект', format: 'Условный', resultKind: 'intermediate' },
      operations: [{ stage: 'Учёт результата', critical: true, requirements: 'Фиксировать условный показатель' }] }
    const create = { cardId, code: 'TEST-CARD', reason: 'Инициация', requirements }
    expect(await request('POST', root, create, header(warehouse)), 403)
    expect(await request('GET', root, undefined, warehouse), 403)
    const createKey = header(tech)
    const draft = expect(await request('POST', root, create, createKey), 201)
    assert.deepEqual(expect(await request('POST', root, create, createKey), 201), draft)
    assert.deepEqual(expect(await request('GET', root, undefined, foreign), 200).cards, [])
    const decision = (id: string, action: string, context: Record<string, string>, severity?: string) =>
      request('POST', `${versions}/${id}/decision`, { action, reason: 'Синтетическое решение', severity }, header(context))
    expect(await decision(draft.versionId, 'publish', foreign), 404)
    expect(await decision(draft.versionId, 'publish', session), 204)
    assert.equal(expect(await request('GET', root, undefined, tech), 200).cards[0].defaultPublishedVersionId, draft.versionId)
    const [left, right] = await Promise.all([
      request('POST', versions, { baseVersionId: draft.versionId, reason: 'Левая правка', requirements }, header(tech)),
      request('POST', versions, { baseVersionId: draft.versionId, reason: 'Правая правка',
        requirements: { ...requirements, operations: [{ stage: 'Явная правка', critical: false, requirements: 'Новое требование' }] } }, header(session)),
    ])
    const applied = expect(left.statusCode === 200 ? left : right, 200)
    const proposed = expect(left.statusCode === 409 ? left : right, 409, 'version_stale')
    assert.equal(proposed.currentVersionId, applied.versionId)
    expect(await decision(proposed.versionId, 'publish', session), 409)
    expect(await decision(applied.versionId, 'publish', tech), 204)
    assert.equal(expect(await request('GET', root, undefined, tech), 200).cards[0].defaultPublishedVersionId, applied.versionId)
    expect(await decision(applied.versionId, 'withdraw', session), 400)
    expect(await decision(applied.versionId, 'withdraw', session, 'critical'), 204)
    const [card] = expect(await request('GET', root, undefined, tech), 200).cards
    assert.equal(card.defaultPublishedVersionId, draft.versionId)
    assert.equal(card.headVersionId, applied.versionId)
    assert.deepEqual(card.versions.map((version: { status: string }) => version.status), ['proposal', 'withdrawn', 'published'])
    assert.deepEqual(card.versions[2].requirements, requirements)
    assert.equal(card.versions[1].decisions.find((entry: { status: string }) => entry.status === 'withdrawn').severity, 'critical')
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM tech_card_versions')).rows[0].count, 3)
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM tech_card_version_decisions')).rows[0].count, 3)
    await assert.rejects(db.query("UPDATE tech_card_versions SET reason='Перезаписано'"), { code: '42501' })
    await assert.rejects(db.query('DELETE FROM tech_card_version_decisions'), { code: '42501' })
    const badMaterial = { ...requirements, materials: [{ itemId: randomUUID(), quantityPerBatch: '2' }] }
    expect(await request('POST', versions, { baseVersionId: applied.versionId, reason: 'Чужой материал', requirements: badMaterial }, header(tech)), 400)
  })
  await t.test('production orders: private drafts, commands, history, atomic approval and withdrawal', async () => {
    const remote = '192.0.2.15'
    const session = { ...webSession(await browserLogin(organizationId, 'chief', 'Chief-Locally-Set', browserOrigin, remote)),
      'x-mf-draft-plan': '3' }
    const tech = webSession(await browserLogin(organizationId, 'test-technologist', 'Synthetic-Role-technologist-Changed', browserOrigin, remote))
    const warehouse = webSession(await browserLogin(organizationId, 'test-warehouse', 'Synthetic-Role-warehouse-Changed', browserOrigin, remote))
    const foreign = webSession(await browserLogin(otherOrg, 'chief', otherPassword, browserOrigin, remote))
    const root = '/production-orders'
    const itemId = randomUUID()
    const proposedItems = [{ itemId, kind: 'finished', name: 'Учебное изделие', sku: 'ОБРАЗЕЦ-ПЗ', unit: 'шт' }]
    const requirements = { construction: 'Учебная конструкция', stageDependencies: [],
      operations: [{ stage: 'Сверка', critical: false, requirements: 'Записать контрольный показатель' }],
      criteria: [{ field: 'Учебная величина', unit: 'мм', comparison: 'min', value: '1.0001', method: 'Учебный метод' }] }
    const orderPlan = { source: { type: 'experimental' }, result: { itemId, kind: 'finished', quantity: '2.001', unit: 'шт', format: 'Образец' },
      priority: 'high', requirements, route: { mixing: false } }
    const spec = { title: 'Пробный план', description: 'Синтетика', proposedItems, orderPlan }
    const save = async (value: object, draftId = randomUUID(), baseRevision = 0, eventId = randomUUID()) => {
      const row = expect(await request('PUT', root + '/drafts/' + draftId, { baseRevision, spec: value }, header(session, eventId), remote), 200)
      return { draftId, draftRevision: row.revision, orderId: randomUUID(), eventId }
    }
    const { eventId, ...input } = await save({ ...spec, title: '', orderPlan: {} })
    const draftPath = root + '/drafts/' + input.draftId
    expect(await request('GET', draftPath, undefined, tech, remote), 403)
    expect(await request('GET', draftPath, undefined, foreign, remote), 404)
    expect(await request('GET', draftPath, undefined, { ...session, 'x-mf-draft-plan': '1' }, remote), 426, 'incompatible_version')
    const legacyEvent = randomUUID()
    expect(await request('PUT', draftPath, { baseRevision: 1, spec: { title: '', description: '' } },
      header(session, legacyEvent), remote), 409, 'incompatible_version')
    expect(await request('GET', root, undefined, warehouse, remote), 403)
    assert.deepEqual(expect(await request('GET', root, undefined, tech, remote), 200).orders, [])
    const incomplete = expect(await request('POST', root, input, header(session), remote), 400)
    assert.deepEqual(incomplete.fields, ['source'])
    expect(await request('POST', root, { ...input, action: 'force_approve' }, header(session), remote), 400)
    const full = await save(spec, input.draftId, 1)
    const submit = { ...input, draftRevision: full.draftRevision }
    expect(await request('POST', root, submit, header(tech), remote), 403)
    const submitKey = header(session)
    const submitted = expect(await request('POST', root, submit, submitKey, remote), 201)
    const id = submitted.orderId
    const path = root + '/' + id
    const decision = (baseVersionId: string, action: string, who: Record<string, string>, reason = 'Учебное решение', commandHeaders = header(who)) =>
      request('POST', path + '/decision', { baseVersionId, action, reason }, commandHeaders, remote)
    assert.equal(submitted.status, 'submitted')
    assert.deepEqual(expect(await request('POST', root, submit, submitKey, remote), 201), submitted)
    expect(await request('POST', root, { ...submit, reason: 'Изменено' }, submitKey, remote), 409, 'idempotency_mismatch')
    assert.deepEqual(expect(await request('GET', path, undefined, tech, remote), 200).versions[0].snapshot.proposedItems, proposedItems)
    expect(await request('GET', path, undefined, foreign, remote), 404)
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM items WHERE id=$1', [itemId])).rows[0].count, 0)
    const lateEvent = randomUUID()
    const mobile = bearer(expect(await androidRequest(await challenge(deviceId, remote), 'Chief-Locally-Set', 'chief',
      deviceKey, organizationId, deviceId, remote), 200).sessionToken)
    const permit = expect(await request('POST', '/auth/offline-permit', { bootMarker: '30' }, header(mobile), remote), 200)
    const { stageDependencies: _unknown, ...oldSignedRequirements } = submitted.versions[0].snapshot.plan.requirements
    const signedLate: DraftEvent = {
      type: 'draft_saved', envelopeVersion: 3, eventId: lateEvent, authorId: permit.authorId, deviceId, occurredAt: permit.issuedAt,
      offlineProof: { signedPermit: permit.signedPermit, anchorId: permit.permitId, elapsedMillis: 0, bootMarker: '30' },
      dependencies: [full.eventId], files: [],
      payload: { draftId: input.draftId, baseRevision: 2, spec: {
        ...spec, title: 'Поздняя правка', proposedItems: submitted.versions[0].snapshot.proposedItems,
        orderPlan: { ...submitted.versions[0].snapshot.plan, source: { type: 'experimental' },
          requirements: oldSignedRequirements },
      } },
    }
    signedLate.deviceSignature = sign('sha256', signedDraftFields(signedLate), deviceKey.privateKey).toString('base64')
    const lateOriginal = JSON.stringify(signedLate, null, 2)
    const deliverLate = () => app.inject({ method: 'POST', url: '/api/v1/sync/events', payload: lateOriginal,
      headers: { ...mobile, 'content-type': 'application/json' }, remoteAddress: remote })
    expect(await deliverLate(), 202)
    assert.equal(expect(await deliverLate(), 200).processingStatus, 'applied')
    assert.deepEqual((await owner.query('SELECT original,original_hash FROM server_events WHERE event_id=$1', [lateEvent])).rows,
      [{ original: lateOriginal, original_hash: hashSecret(canonicalJson(signedLate)) }])
    expect(await request('POST', root, { ...submit, draftRevision: 3, orderId: randomUUID() }, header(session), remote), 409, 'version_stale')
    assert.deepEqual(expect(await request('POST', root, submit, submitKey, remote), 201), submitted)
    assert.equal((await owner.query('SELECT original::jsonb AS original FROM server_events WHERE event_id=$1', [eventId])).rows[0].original.envelopeVersion, 3)
    const decisionBase = submitted.currentVersionId
    expect(await decision(decisionBase, 'approve', session), 403)
    expect(await decision(decisionBase, 'return', tech, '  '), 400)
    expect(await decision(decisionBase, 'return', warehouse), 403)
    const returned = expect(await decision(decisionBase, 'return', tech), 200)
    assert.equal(returned.status, 'returned')
    assert.equal(returned.orderId, id)
    expect(await decision(decisionBase, 'resubmit', session), 400)
    const change = { baseVersionId: decisionBase, reason: 'Уточнение',
      title: 'Исправлено', description: spec.description, plan: submitted.versions[0].snapshot.plan }
    const version = expect(await request('POST', path + '/versions', change, header(session), remote), 200)
    const second = version.currentVersionId
    const proposalKey = header(session)
    const stale = expect(await request('POST', path + '/versions', { ...change, title: 'Предложение' }, proposalKey, remote), 409, 'version_stale')
    assert.equal(stale.currentVersionId, second)
    assert.deepEqual(expect(await request('POST', path + '/versions', { ...change, title: 'Предложение' }, proposalKey, remote), 409), stale)
    expect(await decision(decisionBase, 'approve', tech), 409)
    expect(await decision(second, 'resubmit', session), 200)
    const [regular, forced] = await Promise.all([decision(second, 'approve', tech), decision(second, 'force_approve', session)])
    const approved = expect(regular.statusCode === 200 ? regular : forced, 200)
    expect(regular.statusCode === 409 ? regular : forced, 409, 'version_stale')
    assert.equal(approved.approvedVersionId, second)
    // An approved plan and a client claim cannot stand in for confirmed operation records.
    const operationId = randomUUID()
    const outputLotId = randomUUID()
    const resultEventId = randomUUID()
    const closeEventId = randomUUID()
    const stockBeforeClaims = await db.query('SELECT count(*)::int AS count FROM stock_movements')
    const claim = { envelopeVersion: 1, authorId: permit.authorId, deviceId,
      occurredAt: permit.issuedAt, versionId: second, files: [] }
    expect(await request('POST', '/sync/events', { ...claim, eventId: resultEventId, type: 'operation_result',
      dependencies: [], payload: { operationId, quantity: '1', unit: 'шт', outputLotId, parameters: {} },
    }, mobile, remote), 400, 'invalid_request')
    expect(await request('POST', '/sync/events', { ...claim, eventId: closeEventId, type: 'operation_closed',
      dependencies: [resultEventId], payload: { operationId },
    }, mobile, remote), 400, 'invalid_request')
    assert.equal((await db.query('SELECT 1 FROM server_events WHERE event_id=ANY($1)', [[resultEventId, closeEventId]])).rowCount, 0)
    assert.equal((await db.query('SELECT 1 FROM lots WHERE id=$1', [outputLotId])).rowCount, 0)
    assert.deepEqual((await db.query('SELECT count(*)::int AS count FROM stock_movements')).rows, stockBeforeClaims.rows)
    assert.equal(approved.versions.find((entry: { versionId: string }) => entry.versionId === decisionBase).snapshot.title, spec.title)
    assert.equal(approved.versions.find((entry: { versionId: string }) => entry.versionId === stale.proposalId).proposal, true)
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM items WHERE id=$1', [itemId])).rows[0].count, 1)
    assert.equal((await owner.query("SELECT count(*)::int AS count FROM order_decisions WHERE order_id=$1 AND action IN ('approve','force_approve')", [id])).rows[0].count, 1)
    await assert.rejects(db.query("UPDATE production_order_versions SET reason='rewritten'"), { code: '42501' })
    await assert.rejects(db.query('DELETE FROM order_decisions'), { code: '42501' })
    const copy = await save({ title: 'Копия', description: '', orderPlan: { source: { type: 'copy', orderId: id },
      result: { quantity: '2', unit: 'шт' } } })
    const copyBody = { draftId: copy.draftId, draftRevision: copy.draftRevision, orderId: copy.orderId, action: 'force_approve', reason: 'Проверка копии' }
    const copied = expect(await request('POST', root, copyBody, header(session), remote), 201)
    assert.equal(copied.copiedFromId, id)
    assert.notEqual(copied.orderId, id)
    assert.deepEqual(copied.versions[0].snapshot.plan.requirements, requirements)
    assert.deepEqual(copied.versions[0].snapshot.proposedItems, [])

    const anotherId = randomUUID()
    const duplicateId = randomUUID()
    const conflict = await save({ ...spec, proposedItems: [
      { ...proposedItems[0], itemId: anotherId, sku: 'TRANSACTION-CHECK' },
      { ...proposedItems[0], itemId: duplicateId },
    ], orderPlan: { ...orderPlan, result: { ...orderPlan.result, itemId: anotherId } } })
    const forceBody = { draftId: conflict.draftId, draftRevision: 1, orderId: conflict.orderId, action: 'force_approve', reason: 'Проверка SKU' }
    expect(await request('POST', root, forceBody, header(session), remote), 409, 'item_conflict')
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM production_orders WHERE id=$1', [conflict.orderId])).rows[0].count, 0)
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM items WHERE id=$1', [anotherId])).rows[0].count, 0)

    // A choice made for the new draft survives copying the source's plan.
    const selections = [{ positionId: randomUUID(), quantity: '1', unit: 'шт' }]
    const selectedCopy = await save({ title: 'Копия с собственным выбором', description: '', orderPlan: {
      source: { type: 'copy', orderId: id }, result: { quantity: '2', unit: 'шт' }, route: { selections },
    } })
    const selectedInput = { draftId: selectedCopy.draftId, draftRevision: 1 }
    const checkedCopy = expect(await request('POST', root + '/validate', selectedInput, session, remote), 200)
    assert.deepEqual(checkedCopy.snapshot.plan.route.selections, selections)
    assert.equal(checkedCopy.routeBlockers.length, 1)
    const selectedBody = { ...selectedInput, orderId: selectedCopy.orderId }
    expect(await request('POST', root, { ...selectedBody, action: 'force_approve', reason: 'Проверка' }, header(session), remote), 409)
    const selectedOrder = expect(await request('POST', root, selectedBody, header(session), remote), 201)
    expect(await request('POST', root + '/' + selectedOrder.orderId + '/decision',
      { baseVersionId: selectedOrder.currentVersionId, action: 'approve' }, header(tech), remote), 409)
    const newCopy = await save({ title: 'Другой выбор', description: '', orderPlan: {
      source: { type: 'copy', orderId: selectedOrder.orderId }, result: { quantity: '2', unit: 'шт' },
    } })
    const checkedNew = expect(await request('POST', root + '/validate',
      { draftId: newCopy.draftId, draftRevision: 1 }, session, remote), 200)
    assert.equal(checkedNew.snapshot.plan.route.selections, undefined)
    assert.deepEqual(checkedNew.routeBlockers, [])

    const accounting = `SELECT (SELECT count(*) FROM stock_movements) AS movements,
      (SELECT count(*) FROM reservations) AS reservations, (SELECT count(*) FROM lots) AS lots,
      (SELECT jsonb_object_agg(id,physical_quantity) FROM stock_positions) AS positions`
    const stockBefore = await owner.query(accounting)
    const massItem = (await owner.query("SELECT id FROM items WHERE org_id=$1 AND kind='raw' LIMIT 1", [organizationId])).rows[0].id
    const batches = [{ count: 2, mass: '1.025', unit: 'kg' }, { count: 1, mass: '550.05', unit: 'g' }]
    const rawPlan = { ...orderPlan,
      requirements: { ...requirements, materials: [{ itemId: massItem, quantityPerBatch: '0.001' }] },
      route: { mixing: true, batches },
    }
    // Incoming stock can be eligible and available without any production provenance.
    const positions: { positionId: string; unit: string; availableQuantity: string; qualityState: string }[] =
      expect(await request('GET', '/inventory', undefined, session, remote), 200)
    const available = positions.find(row => row.qualityState === 'eligible' && Number(row.availableQuantity) >= 1)
    assert.ok(available)
    const unconfirmed = await save({ ...spec, proposedItems: [], orderPlan: { ...rawPlan,
      route: { ...rawPlan.route, selections: [{ positionId: available.positionId, quantity: '1', unit: available.unit }] } } })
    const unconfirmedOrder = expect(await request('POST', root, {
      draftId: unconfirmed.draftId, draftRevision: 1, orderId: unconfirmed.orderId,
    }, header(session), remote), 201)
    const unconfirmedPath = root + '/' + unconfirmedOrder.orderId
    expect(await request('GET', unconfirmedPath, undefined, foreign, remote), 404)
    const attempts = await Promise.all([
      request('POST', unconfirmedPath + '/decision', {
        baseVersionId: unconfirmedOrder.currentVersionId, action: 'approve',
      }, header(tech), remote),
      request('POST', unconfirmedPath + '/decision', {
        baseVersionId: unconfirmedOrder.currentVersionId, action: 'force_approve', reason: 'Проверка остатка',
      }, header(session), remote),
    ])
    for (const attempt of attempts) {
      const refusal = expect(attempt, 409, 'invalid_request')
      assert.equal(refusal.routeBlockers.length, 1)
      assert.match(refusal.message, /Отсутствуют подтверждённые сведения.*качестве.*полуфабрикатов/)
    }
    assert.deepEqual(expect(await request('GET', unconfirmedPath, undefined, session, remote), 200), unconfirmedOrder)
    assert.deepEqual((await owner.query(accounting)).rows, stockBefore.rows)

    const planned = await save({ ...spec, proposedItems: [], orderPlan: rawPlan })
    const rawOrder = expect(await request('POST', root, {
      draftId: planned.draftId, draftRevision: 1, orderId: planned.orderId,
    }, header(session), remote), 201)
    assert.equal(rawOrder.status, 'submitted')
    const rawApproval = expect(await request('POST', root + '/' + rawOrder.orderId + '/decision', {
      baseVersionId: rawOrder.currentVersionId, action: 'approve',
    }, header(tech), remote), 200)
    assert.equal(rawApproval.status, 'approved')
    assert.equal(rawApproval.approvedVersionId, rawOrder.currentVersionId)
    assert.deepEqual(rawApproval.versions[0].snapshot.plan, {
      result: rawPlan.result, priority: rawPlan.priority, requirements: rawPlan.requirements, route: rawPlan.route,
    })
    assert.deepEqual((await owner.query(accounting)).rows, stockBefore.rows)
    assert.equal((await db.query('SELECT 1 FROM operations')).rowCount, 0)

    const cardId = randomUUID()
    const cardPath = root + '/tech-cards'
    const cardRequirements = { ...requirements, applicability: { product: 'Учебное изделие', format: 'Образец', resultKind: 'finished', itemId } }
    const card = expect(await request('POST', cardPath, { cardId, code: 'TEST-ORDER-CARD', reason: 'Учебная карта',
      requirements: cardRequirements }, header(tech), remote), 201)
    const decideCard = (version: string, action: string, severity?: string) =>
      request('POST', cardPath + '/' + cardId + '/versions/' + version + '/decision',
        { action, reason: 'Учебное решение', severity }, header(tech), remote)
    const cardSpec = { title: 'ПЗ по карте', description: '', orderPlan: { source: { type: 'card', cardId },
      result: { quantity: '1', unit: 'шт' }, route: { mixing: false } } }
    const byCard = await save(cardSpec)
    const cardBody = { draftId: byCard.draftId, draftRevision: 1, orderId: byCard.orderId }
    expect(await request('POST', root, cardBody, header(session), remote), 409, 'version_stale')
    expect(await decideCard(card.versionId, 'publish'), 204)
    const fromCard = expect(await request('POST', root, cardBody, header(session), remote), 201)
    assert.equal(fromCard.versions[0].cardVersionId, card.versionId)
    assert.deepEqual(fromCard.versions[0].snapshot.plan.requirements, requirements)
    const savedCardDraft = expect(await request('POST', root + '/' + fromCard.orderId + '/versions', {
      baseVersionId: fromCard.currentVersionId, reason: 'План и отдельная карта', title: 'Уточнено', description: '',
      plan: fromCard.versions[0].snapshot.plan, cardDraft: true,
    }, header(tech), remote), 200)
    const separateDraft = savedCardDraft.versions[0].cardDraftVersionId
    assert.ok(separateDraft)
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM tech_card_version_decisions WHERE version_id=$1', [separateDraft])).rows[0].count, 0)
    expect(await decideCard(separateDraft, 'publish'), 204)
    const latest = await save(cardSpec)
    const latestOrder = expect(await request('POST', root, { draftId: latest.draftId, draftRevision: 1, orderId: latest.orderId },
      header(session), remote), 201)
    assert.equal(latestOrder.versions[0].cardVersionId, separateDraft)
    const [approvedLatest, returnedLatest] = await Promise.all(['approve', 'return'].map(action =>
      request('POST', root + '/' + latestOrder.orderId + '/decision', { baseVersionId: latestOrder.currentVersionId,
        action, reason: 'Учебная гонка решений' }, header(tech), remote)))
    assert.deepEqual([approvedLatest.statusCode, returnedLatest.statusCode].sort(), [200, 409])
    assert.equal((await owner.query("SELECT count(*)::int AS count FROM order_decisions WHERE order_id=$1 AND action IN ('approve','return')",
      [latestOrder.orderId])).rows[0].count, 1)
    const earlier = await save({ ...cardSpec, orderPlan: { ...cardSpec.orderPlan, source: { type: 'card', cardId, versionId: card.versionId } } })
    assert.equal(expect(await request('POST', root, { draftId: earlier.draftId, draftRevision: 1, orderId: earlier.orderId },
      header(session), remote), 201).versions[0].cardVersionId, card.versionId)
    expect(await decideCard(card.versionId, 'withdraw', 'critical'), 204)
    expect(await request('POST', root + '/' + fromCard.orderId + '/decision', {
      baseVersionId: savedCardDraft.currentVersionId, action: 'approve',
    }, header(tech), remote), 409, 'version_stale')
    const revokedCopy = await save({ title: 'Копия', description: '', orderPlan: {
      source: { type: 'copy', orderId: fromCard.orderId }, result: { unit: 'шт', quantity: '1' },
    } })
    expect(await request('POST', root, { draftId: revokedCopy.draftId, draftRevision: 1, orderId: revokedCopy.orderId },
      header(session), remote), 409, 'version_stale')
  })
  await t.test('route confirmation: approved raw plan, scope, withdrawal and atomic replay', async routeTest => {
    const remote = '192.0.2.16'
    const session = { ...webSession(await browserLogin(organizationId, 'chief', 'Chief-Locally-Set', browserOrigin, remote)),
      'x-mf-draft-plan': '3' }
    const tech = webSession(await browserLogin(organizationId, 'test-technologist', 'Synthetic-Role-technologist-Changed', browserOrigin, remote))
    const foreign = webSession(await browserLogin(otherOrg, 'chief', otherPassword, browserOrigin, remote))
    const root = '/production-orders'
    const items = (await db.query("SELECT id, kind FROM items WHERE org_id=$1 AND kind IN ('raw','finished') ORDER BY sku", [organizationId])).rows
    const stages = ['Учебный замес', 'Контроль результата']
    const mandatory = { predecessor: stages[0], successor: stages[1] }
    const requirements = {
      stageDependencies: [mandatory],
      applicability: { product: 'Учебное изделие', format: 'Образец', resultKind: 'finished',
        itemId: items.find(item => item.kind === 'finished').id },
      operations: stages.map(stage => ({ stage, critical: false, requirements: 'Условные данные' })),
      materials: [{ itemId: items.find(item => item.kind === 'raw').id, quantityPerBatch: '1' }],
      criteria: [{ field: 'Учебный показатель', unit: 'шт', comparison: 'equal', value: '1', method: 'Учебный метод' }],
    }
    const cardId = randomUUID()
    const card = expect(await request('POST', root + '/tech-cards',
      { cardId, code: 'SYNTHETIC-ROUTE-CHAIN', reason: 'Учебная карта', requirements }, header(tech), remote), 201)
    const decideCard = (action: 'publish' | 'withdraw', severity?: 'noncritical' | 'critical', version = card.versionId) =>
      request('POST', root + '/tech-cards/' + cardId + '/versions/' + version + '/decision',
        { action, reason: 'Учебное решение', severity }, header(tech), remote)
    expect(await decideCard('publish'), 204)
    const submit = async (versionId = card.versionId, sourceCardId: string = cardId,
      batches = [{ count: 1, mass: '1', unit: 'g' }]) => {
      const draftId = randomUUID()
      const { revision } = expect(await request('PUT', root + '/drafts/' + draftId, { baseRevision: 0, spec: {
        title: 'Учебный маршрут из сырья', description: '', orderPlan: {
          source: { type: 'card', cardId: sourceCardId, versionId }, result: { quantity: '1', unit: 'шт' },
          route: { mixing: true, batches },
        },
      } }, header(session), remote), 200)
      return expect(await request('POST', root, { draftId, draftRevision: revision, orderId: randomUUID() },
        header(session), remote), 201)
    }
    const decide = (order: { orderId: string; currentVersionId: string }, action: string) =>
      request('POST', root + '/' + order.orderId + '/decision', {
        baseVersionId: order.currentVersionId, action, reason: 'Учебное решение',
      }, header(tech), remote)
    const routeFor = (baseVersionId: string) => {
      const operationId = randomUUID()
      return { baseVersionId, selectedInputs: [], operations: [
        { operationId, stage: stages[0], workshopId, predecessorIds: [] },
        { operationId: randomUUID(), stage: stages[1], workshopId, predecessorIds: [operationId] },
      ] }
    }
    const issue = (order: { orderId: string; currentVersionId: string }, operationId: string, headers = header(session)) =>
      request('PUT', root + '/' + order.orderId + '/operations/' + operationId + '/issue',
        { baseVersionId: order.currentVersionId }, headers, remote)
    const issueEffects = async () => (await owner.query(`
      SELECT (SELECT count(*) FROM operation_issues) AS issues,
        (SELECT count(*) FROM security_audit WHERE action='production_order_operation_issued') AS audit,
        (SELECT count(*) FROM command_idempotency WHERE operation='production_order_issue_operation') AS commands`)).rows[0]
    const order = await submit()
    const routePath = root + '/' + order.orderId + '/route'
    const proposed = routeFor(order.currentVersionId)
    expect(await request('PUT', routePath, proposed, header(session), remote), 409, 'version_stale')
    const approved = expect(await decide(order, 'approve'), 200)

    const routeEffects = async () => (await owner.query(`
      SELECT (SELECT count(*) FROM route_confirmations) AS routes, (SELECT count(*) FROM operations) AS stages,
        (SELECT count(*) FROM operation_dependencies) AS dependencies,
        (SELECT count(*) FROM security_audit WHERE action='production_order_route_confirmed') AS audit,
        (SELECT count(*) FROM stock_movements) AS movements, (SELECT count(*) FROM reservations) AS reserves,
        (SELECT count(*) FROM lots) AS lots, (SELECT count(*) FROM items) AS items,
        (SELECT jsonb_object_agg(id,physical_quantity) FROM stock_positions) AS stock`)).rows[0]
    await routeTest.test('raw material demand scales the approved snapshot without touching inventory', () => verifyRawMaterialDemand({
      owner, organizationId, order, requirements, session, tech, foreign, submit, decide, routeEffects,
      request: (method, path, body, headers) => request(method, path, body, headers, remote),
    }))
    const before = await routeEffects()
    const apply = (input: object = proposed, headers: Record<string, string> = header(session), target = routePath) =>
      request('PUT', target, input, headers, remote)
    expect(await apply(proposed, {}), 401)
    expect(await apply(proposed, header(tech)), 403)
    expect(await apply(proposed, header(foreign)), 404)
    expect(await apply(proposed, { cookie: session.cookie, origin: browserOrigin }), 403)
    expect(await apply(proposed, session), 400)
    expect(await apply(routeFor(randomUUID())), 409, 'version_stale')
    const [first, next] = proposed.operations
    expect(await apply({ ...proposed, operations: [first, { ...next, workshopId: otherWorkshop }] }), 403)
    expect(await apply({ ...proposed, operations: [first] }), 400)
    expect(await apply({ ...proposed, operations: [first, { ...next, stage: 'Другая стадия' }] }), 400)
    expect(await apply({ ...proposed, operations: [first, { ...next, operationId: first.operationId }] }), 400)
    expect(await apply({ ...proposed, operations: [{ ...first, predecessorIds: [next.operationId] }, next] }), 400)
    expect(await apply({ ...proposed, operations: [first, { ...next, predecessorIds: [randomUUID()] }] }), 400)
    const omitted = expect(await apply({ ...proposed, operations: [first, { ...next, predecessorIds: [] }] }), 400, 'invalid_request')
    assert.equal(omitted.predecessor, mandatory.predecessor)
    assert.equal(omitted.successor, mandatory.successor)
    expect(await apply({ ...proposed, selectedInputs: [{ positionId: randomUUID(), quantity: '1' }] }), 400)
    assert.deepEqual(await routeEffects(), before)
    assert.equal((await db.query("SELECT 1 FROM command_idempotency WHERE operation='production_order_confirm_route' AND response->>'orderId'=$1", [order.orderId])).rowCount, 0)
    assert.deepEqual(expect(await request('GET', root + '/' + order.orderId, undefined, tech, remote), 200), approved)

    const beforeIssue = await issueEffects()
    expect(await issue(order, first.operationId), 409, 'version_stale')
    assert.deepEqual(await issueEffects(), beforeIssue)

    const headers = header(session)
    const concurrent = await Promise.all([apply(proposed, headers), apply(proposed)])
    const confirmed = expect(concurrent[0], 200)
    assert.deepEqual(expect(concurrent[1], 200), confirmed)
    const { routeConfirmation, ...unchangedOrder } = confirmed
    assert.deepEqual(unchangedOrder, approved)
    assert.equal(routeConfirmation.versionId, order.currentVersionId)
    assert.equal(routeConfirmation.authorId, order.createdBy)
    assert.deepEqual(approved.versions[0].snapshot.plan.requirements.stageDependencies, [mandatory])
    expect(await request('POST', root + '/' + order.orderId + '/versions', {
      baseVersionId: order.currentVersionId, reason: 'Проверка закреплённых требований', title: 'Граф', description: '',
      plan: { ...approved.versions[0].snapshot.plan,
        requirements: { ...approved.versions[0].snapshot.plan.requirements, stageDependencies: [] } },
    }, header(tech), remote), 400, 'invalid_request')
    assert.deepEqual(routeConfirmation.operations, [...proposed.operations].sort((a, b) => a.operationId.localeCompare(b.operationId)))
    assert.deepEqual(expect(await request('GET', root + '/' + order.orderId, undefined, tech, remote), 200), confirmed)
    const after = await routeEffects()
    assert.deepEqual(after, { ...before, routes: String(BigInt(before.routes) + 1n), stages: String(BigInt(before.stages) + 2n),
      dependencies: String(BigInt(before.dependencies) + 1n), audit: String(BigInt(before.audit) + 1n) })
    assert.deepEqual(expect(await apply(proposed, headers), 200), confirmed)
    assert.deepEqual(expect(await apply({ ...proposed, operations: [next, first] }), 200), confirmed)
    expect(await apply(routeFor(order.currentVersionId), headers), 409, 'idempotency_mismatch')
    expect(await apply(routeFor(order.currentVersionId)), 409, 'version_stale')
    assert.deepEqual(await routeEffects(), after)
    await assert.rejects(db.query("UPDATE route_confirmations SET at=clock_timestamp()"), { code: '42501' })
    await assert.rejects(db.query('DELETE FROM operations'), { code: '42501' })
    await assert.rejects(db.query('DELETE FROM operation_dependencies'), { code: '42501' })
    await assert.rejects(db.query(`
      INSERT INTO operations (org_id,order_id,order_version_id,id,workshop_id,stage)
      VALUES ($1,$2,$3,$4,$5,'Чужой участок')`,
    [organizationId, order.orderId, order.currentVersionId, randomUUID(), otherWorkshop]), { code: '23503' })

    expect(await issue(order, first.operationId, header(tech)), 403)
    expect(await issue(order, first.operationId, header(foreign)), 404)
    expect(await issue(order, first.operationId, header({ cookie: session.cookie, origin: browserOrigin })), 403)
    expect(await issue(order, next.operationId), 409, 'version_stale')
    assert.deepEqual(await issueEffects(), beforeIssue)

    const queuePath = '/operations?workshopId=' + workshopId
    const queue = (access: Record<string, string> = session, url = queuePath) => request('GET', url, undefined, access, remote)
    assert.deepEqual(expect(await queue(), 200), [])

    const issueKey = header(session)
    const deliveries = await Promise.all([issue(order, first.operationId, issueKey), issue(order, first.operationId)])
    const receipt = expect(deliveries[0], 200)
    assert.deepEqual(receipt, {
      orderId: order.orderId, operationId: first.operationId, versionId: order.currentVersionId,
      workshopId, authorId: order.createdBy, issuedAt: new Date(receipt.issuedAt).toISOString(),
    })
    assert.deepEqual(expect(deliveries[1], 200), receipt)
    assert.deepEqual(expect(await issue(order, first.operationId, issueKey), 200), receipt)
    assert.deepEqual(await issueEffects(), { issues: '1', audit: '1', commands: '2' })
    assert.deepEqual(await routeEffects(), after)
    await routeTest.test('workshop queue exposes only issued summaries to authorized workshop users', async () => {
      const summary = { operationId: first.operationId, orderId: order.orderId, versionId: order.currentVersionId,
        workshopId, stage: stages[0], status: 'planned' }
      const another = expect(await request('GET', '/workshops', undefined, session, remote), 200)
        .find((row: { workshopId: string }) => row.workshopId !== workshopId).workshopId
      const beforeReads = await issueEffects()
      const read = await queue()
      assert.equal(read.headers['cache-control'], 'no-store')
      assert.deepEqual(expect(read, 200), [summary])
      assert.deepEqual(expect(await queue(session, queuePath + '&orderId=' + order.orderId.toUpperCase()), 200), [summary])
      assert.deepEqual(expect(await queue(session, queuePath + '&orderId=' + randomUUID()), 200), [])
      assert.deepEqual(expect(await queue(session, '/operations?workshopId=' + another), 200), [])
      expect(await queue({}, queuePath), 401)
      expect(await queue(session, '/operations'), 400)
      expect(await queue(session, '/operations?workshopId=invalid'), 400)
      expect(await queue(session, '/operations?workshopId=' + otherWorkshop), 404)
      expect(await queue(foreign), 404)

      for (const role of ['supervisor', 'operator', 'technologist', 'qa', 'warehouse']) {
        const login = expect(await androidRequest(await challenge(deviceId, remote), 'Synthetic-Role-' + role + '-Changed',
          'test-' + role, deviceKey, organizationId, deviceId, remote), 200)
        const mobile = bearer(login.sessionToken)
        if (role !== 'supervisor' && role !== 'operator') {
          expect(await queue(mobile), 403)
          continue
        }
        const { employee } = expect(await request('GET', '/me', undefined, mobile, remote), 200)
        const updateScope = (workshopIds: string[]) =>
          request('PATCH', '/employees/' + employee.employeeId, { workshopIds }, header(session), remote)
        expect(await queue(mobile), 404)
        expect(await updateScope([workshopId]), 200)
        assert.deepEqual(expect(await queue(mobile), 200), [role === "supervisor" ? { ...summary, priority: "normal" } : summary])
        expect(await queue(mobile, '/operations?workshopId=' + another), 404)
        expect(await updateScope(employee.workshopIds), 200)
        expect(await queue(mobile), 404)
        expect(await request('POST', '/auth/logout', {}, mobile, remote), 204)
        expect(await queue(mobile), 401)
      }
      assert.deepEqual(await issueEffects(), beforeReads)
      assert.deepEqual(await routeEffects(), after)
    })
    const assign = (target: string, employeeId: string, access = header(session), reason = 'Учебное назначение') =>
      request('POST', '/operations/' + target + '/assignment', { employeeId, reason }, access, remote)
    await routeTest.test('first individual assignment preserves workshop scope and writes once', async assignmentTest => {
      const employee = async (role: string) => (await owner.query<{ id: string; workshopId: string }>(`
        SELECT e.id, ew.workshop_id AS "workshopId" FROM employees e
        JOIN employee_workshops ew ON (ew.org_id,ew.employee_id)=(e.org_id,e.id)
        WHERE (e.org_id,e.login)=($1,$2)`, [organizationId, 'test-' + role])).rows[0]
      const operator = await employee('operator')
      const supervisor = await employee('supervisor')
      const nonoperator = await employee('qa')
      const update = (id: string, body: object) =>
        request('PATCH', '/employees/' + id, body, header(session), remote)
      const login = expect(await androidRequest(await challenge(deviceId, remote), 'Synthetic-Role-supervisor-Changed',
        'test-supervisor', deviceKey, organizationId, deviceId, remote), 200)
      const master = bearer(login.sessionToken)
      const key = header(master)
      const target = first.operationId
      const beforeAssignment = await routeEffects()
      expect(await assign(target, operator.id, header(foreign)), 404)
      expect(await assign(target, operator.id, header(tech)), 403)
      expect(await assign(target, operator.id, key), 404)
      expect(await assign(next.operationId, operator.id), 404)
      expect(await assign(target, operator.id), 403)
      expect(await update(nonoperator.id, { workshopIds: [workshopId] }), 200)
      expect(await assign(target, nonoperator.id), 403)
      expect(await update(operator.id, { workshopIds: [workshopId], blocked: true }), 200)
      expect(await assign(target, operator.id), 403)
      expect(await update(operator.id, { blocked: false }), 200)
      assert.equal((await db.query('SELECT 1 FROM operation_assignments')).rowCount, 0)

      expect(await update(supervisor.id, { workshopIds: [workshopId] }), 200)
      const replies = await Promise.all([assign(target, operator.id, key), assign(target, operator.id)])
      const saved = expect(replies[0], 200)
      assert.equal(saved.assignment.employeeId, operator.id)
      assert.ok([supervisor.id, order.createdBy].includes(saved.assignment.authorId))
      assert.equal(saved.assignment.reason, 'Учебное назначение')
      assert.equal(saved.workshopId, workshopId)
      assert.deepEqual(expect(replies[1], 200), saved)
      assert.deepEqual(expect(await assign(target, operator.id, key), 200), saved)
      expect(await assign(target, operator.id, key, 'Другая причина'), 409, 'idempotency_mismatch')
      expect(await assign(target, operator.id, header(session), 'Другая причина'), 409, 'version_stale')

      await assignmentTest.test('only the assigned operator sees the personal mark', async personalTest => {
        const personal = '/operations/my-assignments?workshopId=' + workshopId
        const password = 'Synthetic-Queue-Second-Temporary'
        expect(await request('POST', '/employees', {
          login: 'queue-second', name: 'Синтетический второй оператор', temporaryPassword: password,
          role: 'operator', workshopIds: [workshopId],
        }, header(session), remote), 201)
        const signIn = async (name: string, secret: string) =>
          expect(await androidRequest(await challenge(deviceId, remote), secret, name, deviceKey, organizationId, deviceId, remote), 200)
        const assignedLogin = await signIn('test-operator', 'Synthetic-Role-operator-Changed')
        const assigned = bearer(assignedLogin.sessionToken)
        const temporary = await signIn('queue-second', password)
        const otherLogin = expect(await request('POST', '/auth/password', { newPassword: password + '-Changed' },
          bearer(temporary.sessionToken), remote), 200)
        const secondOperator = bearer(otherLogin.sessionToken)
        const marker = await queue(assigned, personal)
        assert.equal(marker.headers['cache-control'], 'no-store')
        assert.deepEqual(expect(marker, 200), [target])
        assert.deepEqual(expect(await queue(secondOperator, personal), 200), [])
        const common = expect(await queue(assigned), 200)
        assert.deepEqual(common, expect(await queue(secondOperator), 200))
        assert.deepEqual(common, [{ operationId: target, orderId: order.orderId, versionId: order.currentVersionId,
          workshopId, stage: stages[0], status: 'planned' }])
        expect(await queue(secondOperator, personal + '&employeeId=' + operator.id), 400)
        expect(await queue(master, personal), 403)
        expect(await update(operator.id, { workshopIds: [] }), 200)
        expect(await queue(assigned, personal), 404)
        assert.deepEqual(expect(await queue(secondOperator, personal), 200), [])
        expect(await update(operator.id, { workshopIds: [workshopId] }), 200)

        await personalTest.test('reassignment preserves the original and moves the personal mark once', async () => {
          const { employee: replacement } = expect(await request('GET', '/me', undefined, secondOperator, remote), 200)
          const reassignmentSession = await signIn('test-supervisor', 'Synthetic-Role-supervisor-Changed')
          await verifyOperationReassignment({
            request: (method, path, payload, access) => request(method, path, payload, access, remote),
            db, owner, target, workshopId, operatorId: operator.id, replacementId: replacement.employeeId,
            supervisorId: supervisor.id, nonoperatorId: nonoperator.id, master: bearer(reassignmentSession.sessionToken),
            assigned, secondOperator, chief: session, foreign,
          })
          assert.deepEqual(expect(await assign(target, operator.id, key), 200), saved)
          expect(await assign(target, operator.id), 409, 'version_stale')
        })
      })

      expect(await update(supervisor.id, { workshopIds: [supervisor.workshopId] }), 200)
      expect(await assign(target, operator.id, key), 404)
      expect(await update(operator.id, { workshopIds: [operator.workshopId] }), 200)
      expect(await update(nonoperator.id, { workshopIds: [nonoperator.workshopId] }), 200)
      const effects = (await owner.query(`
        SELECT (SELECT count(*) FROM operation_assignments WHERE revision=1) AS facts,
          (SELECT count(*) FROM security_audit WHERE action='operation_assigned') AS audit,
          (SELECT count(*) FROM command_idempotency WHERE operation='operation_assign') AS commands`)).rows[0]
      assert.deepEqual(effects, { facts: '1', audit: '1', commands: '2' })
      assert.deepEqual(await routeEffects(), beforeAssignment)
      await assert.rejects(db.query('DELETE FROM operation_assignments'), { code: '42501' })
    })

    await assert.rejects(db.query('UPDATE operation_issues SET at=clock_timestamp()'), { code: '42501' })
    await assert.rejects(db.query('DELETE FROM operation_issues'), { code: '42501' })
    await assert.rejects(db.query(`
      INSERT INTO operation_issues (org_id,order_id,order_version_id,operation_id,author_id) VALUES ($1,$2,$3,$4,$5)`,
    [organizationId, order.orderId, order.currentVersionId, randomUUID(), order.createdBy]), { code: '23503' })

    const revision = expect(await request('POST', root + '/' + order.orderId + '/versions', {
      baseVersionId: order.currentVersionId, reason: 'Новая версия', title: 'Новая версия', description: '',
      plan: approved.versions[0].snapshot.plan,
    }, header(tech), remote), 200)
    expect(await apply(proposed), 409, 'version_stale')
    assert.equal(revision.routeConfirmation, undefined)
    const newlyApproved = expect(await decide(revision, 'approve'), 200)
    assert.equal(newlyApproved.routeConfirmation, undefined)
    expect(await assign(first.operationId, otherEmployee), 409, 'version_stale')
    assert.deepEqual(expect(await queue(), 200), [])
    assert.equal((await db.query('SELECT 1 FROM operation_issues WHERE operation_id=$1', [first.operationId])).rowCount, 1)
    expect(await apply(proposed), 409, 'version_stale')
    const revisedRoute = routeFor(newlyApproved.approvedVersionId)
    const afterIssue = await issueEffects()
    assert.deepEqual(expect(await apply(proposed, headers), 200), confirmed)
    expect(await issue(order, first.operationId, headers), 409, 'version_stale')
    expect(await issue(newlyApproved, first.operationId), 409, 'version_stale')
    expect(await apply({ ...revisedRoute, operations: [
      { ...first, stage: stages[0] }, { ...revisedRoute.operations[1], predecessorIds: [first.operationId] },
    ] }), 409, 'version_stale')
    assert.deepEqual(await routeEffects(), after)
    expect(await apply(revisedRoute), 200)

    const paused = expect(await decide(await submit(), 'approve'), 200)
    const pausedRoute = routeFor(paused.currentVersionId)
    expect(await apply(pausedRoute, header(session), root + '/' + paused.orderId + '/route'), 200)
    const beforeWithdrawal = await routeEffects()
    expect(await decideCard('withdraw', 'noncritical'), 204)
    expect(await issue(newlyApproved, revisedRoute.operations[0].operationId), 409, 'version_stale')
    expect(await apply(revisedRoute), 409, 'version_stale')
    expect(await decide(paused, 'pause_after_withdrawal'), 200)
    expect(await apply(routeFor(paused.currentVersionId), header(session), root + '/' + paused.orderId + '/route'), 409, 'version_stale')
    assert.deepEqual(expect(await apply(proposed, headers), 200), confirmed)
    expect(await issue(paused, pausedRoute.operations[0].operationId), 409, 'version_stale')
    assert.deepEqual(await issueEffects(), afterIssue)
    assert.deepEqual(await routeEffects(), beforeWithdrawal)
    expect(await decide(newlyApproved, 'continue_after_withdrawal'), 200)
    expect(await issue(newlyApproved, revisedRoute.operations[0].operationId), 200)
    assert.deepEqual(expect(await queue(), 200), [{
      operationId: revisedRoute.operations[0].operationId, orderId: order.orderId,
      versionId: newlyApproved.approvedVersionId, workshopId, stage: stages[0], status: 'planned',
    }])
    const continued = expect(await apply(revisedRoute), 200)
    assert.equal(continued.routeConfirmation.versionId, newlyApproved.approvedVersionId)

    await routeTest.test('crew assignment and a roster change project only the current members', () => verifyCrewAssignment({
      db, owner, workshopId, operationId: revisedRoute.operations[0].operationId, chief: session, foreign, foreignEmployeeId: otherEmployee,
      request: (method, path, body, access) => request(method, path, body, access, '192.0.2.200'),
      async signIn(login, password) {
        const temporary = expect(await androidRequest(await challenge(deviceId, '192.0.2.200'), password,
          login, deviceKey, organizationId, deviceId, '192.0.2.200'), 200)
        const access = bearer(temporary.sessionToken)
        return temporary.status === 'password_change_required'
          ? bearer(expect(await request('POST', '/auth/password', { newPassword: password + '-Changed' }, access, '192.0.2.200'), 200).sessionToken)
          : access
      },
    }))

    const criticalCard = expect(await request('POST', root + '/tech-cards/' + cardId + '/versions', {
      baseVersionId: card.versionId, reason: 'Учебная замена карты', requirements,
    }, header(tech), remote), 200)
    expect(await decideCard('publish', undefined, criticalCard.versionId), 204)
    const critical = expect(await decide(await submit(criticalCard.versionId), 'approve'), 200)
    const staleRace = expect(await decide(await submit(criticalCard.versionId), 'approve'), 200)
    const criticalRoute = routeFor(critical.currentVersionId)
    expect(await apply(criticalRoute, header(session), root + '/' + critical.orderId + '/route'), 200)
    const repeatableUrl = new URL(required('C11_TEST_APP_URL'))
    repeatableUrl.searchParams.set('options', '-c search_path=public,pg_catalog -c default_transaction_isolation=repeatable\\ read')
    const repeatable = connect(repeatableUrl.toString())
    t.after(() => repeatable.end())
    assert.equal((await repeatable.query('SHOW default_transaction_isolation')).rows[0].default_transaction_isolation, 'repeatable read')
    assert.equal((await repeatable.query('SELECT current_user')).rows[0].current_user, role)
    const raceApp = await buildApp({ ...appOptions, db: repeatable, environment: 'test' })
    t.after(() => raceApp.close())
    const afterLockWait = async (target: { orderId: string; currentVersionId: string }, change: (writer: PoolClient) => Promise<unknown>) => {
      const key = randomUUID()
      let response: Promise<LightMyRequestResponse> | undefined
      await transaction(owner, async writer => {
        await lockOrganization(writer, organizationId)
        const { pid } = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0]
        response = Promise.resolve(raceApp.inject({
          method: 'PUT', url: path(root + '/' + target.orderId + '/route'), payload: routeFor(target.currentVersionId),
          headers: header(session, key), remoteAddress: remote,
        }))
        const deadline = AbortSignal.timeout(10_000)
        for (;;) {
          deadline.throwIfAborted()
          const waiting = await owner.query(`
            SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND usename=$1
            AND wait_event_type='Lock' AND wait_event='advisory' AND $2=ANY(pg_blocking_pids(pid))`, [role, pid])
          if (waiting.rowCount) break
        }
        await change(writer)
      })
      assert.ok(response)
      const failure = expect(await response, 409, 'version_stale')
      assert.equal((await db.query('SELECT 1 FROM command_idempotency WHERE request_id=$1', [key])).rowCount, 0)
      return failure
    }
    const beforeWaits = await routeEffects()
    const newVersionId = randomUUID()
    const sawRevision = await afterLockWait(staleRace, async writer => {
      await writer.query(`
        INSERT INTO production_order_versions (org_id,order_id,id,version,base_version_id,proposal,tech_card_version_id,author_id,reason,snapshot)
        SELECT org_id,order_id,$2,version+1,id,false,tech_card_version_id,author_id,'Учебная правка под замком',snapshot
        FROM production_order_versions WHERE id=$1`, [staleRace.currentVersionId, newVersionId])
      await writer.query("UPDATE production_orders SET status='submitted',current_version_id=$2 WHERE id=$1", [staleRace.orderId, newVersionId])
    })
    assert.equal(sawRevision.currentVersionId, newVersionId)
    const sawWithdrawal = await afterLockWait(critical, writer => writer.query(`
      INSERT INTO tech_card_version_decisions (org_id,version_id,status,severity,reason,author_id)
      SELECT org_id,id,'withdrawn','critical','Учебный отзыв под замком',author_id FROM tech_card_versions WHERE id=$1`,
    [criticalCard.versionId]))
    assert.match(sawWithdrawal.message, /отозвана/)
    const historical = await raceApp.inject({
      method: 'PUT', url: path(routePath), payload: proposed, headers, remoteAddress: remote,
    })
    assert.deepEqual(expect(historical, 200), confirmed)
    assert.deepEqual(await routeEffects(), beforeWaits)
    expect(await decide(critical, 'continue_after_withdrawal'), 200)
    expect(await apply(routeFor(critical.currentVersionId), header(session), root + '/' + critical.orderId + '/route'), 409, 'version_stale')
    const beforeCriticalIssue = await issueEffects()
    expect(await issue(critical, criticalRoute.operations[0].operationId), 409, 'version_stale')
    assert.deepEqual(await issueEffects(), beforeCriticalIssue)
    assert.deepEqual(await routeEffects(), beforeWaits)

    const parallelCardId = randomUUID()
    // A card code and stage labels must not impose implicit edges between parallel stages.
    const parallelStages = [...stages, 'Общий учебный контроль']
    const parallelRequirements = { ...requirements,
      operations: [parallelStages[2], ...stages].map(stage => ({ ...requirements.operations[0], stage })),
      stageDependencies: stages.map(predecessor => ({ predecessor, successor: parallelStages[2] })) }
    const parallelCard = expect(await request('POST', root + '/tech-cards', {
      cardId: parallelCardId, code: 'SYNTHETIC-RAW-ROUTE', reason: 'Учебные параллельные ветви',
      requirements: parallelRequirements,
    }, header(tech), remote), 201)
    expect(await request('POST', root + '/tech-cards/' + parallelCardId + '/versions/' + parallelCard.versionId + '/decision',
      { action: 'publish', reason: 'Учебное решение' }, header(tech), remote), 204)
    const parallel = expect(await decide(await submit(parallelCard.versionId, parallelCardId), 'approve'), 200)
    const [a, b, control] = parallelStages.map(stage => ({ operationId: randomUUID(), stage, workshopId, predecessorIds: [] as string[] }))
    control.predecessorIds = [a.operationId, b.operationId].sort()
    const operations = [a, b, control]
    const parallelResult = expect(await apply({ baseVersionId: parallel.currentVersionId, selectedInputs: [], operations },
      header(session), root + '/' + parallel.orderId + '/route'), 200)
    assert.deepEqual(parallelResult.routeConfirmation.operations, operations.sort((left, right) => left.operationId.localeCompare(right.operationId)))
    const updatedCard = expect(await request('POST', root + '/tech-cards/' + parallelCardId + '/versions', {
      baseVersionId: parallelCard.versionId, reason: 'Новое явно пустое множество связей',
      requirements: { ...parallelRequirements, stageDependencies: [] },
    }, header(tech), remote), 200)
    expect(await request('POST', root + '/tech-cards/' + parallelCardId + '/versions/' + updatedCard.versionId + '/decision',
      { action: 'publish', reason: 'Учебное решение' }, header(tech), remote), 204)
    const parallelPath = root + '/' + parallel.orderId
    assert.deepEqual(expect(await request('GET', parallelPath, undefined, tech, remote), 200), parallelResult)
    const copiedDraft = randomUUID()
    expect(await request('PUT', root + '/drafts/' + copiedDraft, { baseRevision: 0, spec: {
      title: 'Копия графа', description: '',
      orderPlan: { source: { type: 'copy', orderId: parallel.orderId }, result: { unit: 'шт', quantity: '1' } },
    } }, header(session), remote), 200)
    const copied = expect(await request('POST', root, { draftId: copiedDraft, draftRevision: 1, orderId: randomUUID() },
      header(session), remote), 201)
    assert.equal(copied.versions[0].cardVersionId, parallelCard.versionId)
    assert.deepEqual(copied.versions[0].snapshot.plan.requirements.stageDependencies, parallelRequirements.stageDependencies)
    const updated = expect(await request('POST', parallelPath + '/versions', {
      baseVersionId: parallel.currentVersionId, reason: 'Выбрана новая версия карты', title: 'Новая карта', description: '',
      plan: parallelResult.versions[0].snapshot.plan, replacementCard: { cardId: parallelCardId, versionId: updatedCard.versionId },
    }, header(tech), remote), 200)
    const approvedWithReplacement = expect(await decide(updated, 'approve'), 200)
    assert.equal(approvedWithReplacement.versions[0].cardVersionId, updatedCard.versionId)
    assert.deepEqual(approvedWithReplacement.versions[0].snapshot.plan.requirements.stageDependencies, [])
    assert.deepEqual(approvedWithReplacement.versions[1].snapshot, parallelResult.versions[0].snapshot)

    const cycle = { predecessor: stages[1], successor: stages[0] }
    expect(await request('POST', root + '/tech-cards', {
      cardId: randomUUID(), code: 'SYNTHETIC-CYCLIC-GRAPH', reason: 'Проверка цикла',
      requirements: { ...requirements, stageDependencies: [mandatory, cycle] },
    }, header(tech), remote), 400, 'invalid_request')
    const legacyDraftId = randomUUID()
    const legacyEventId = randomUUID()
    const legacyOrderId = randomUUID()
    const { stageDependencies: _omitted, applicability, ...legacyRequirements } = requirements
    const oldPlan = {
      source: { type: 'experimental' },
      result: { kind: 'finished', format: 'Образец', itemId: applicability.itemId, unit: 'шт', quantity: '1' },
      requirements: legacyRequirements, route: { mixing: true, batches: [{ count: 1, mass: '1', unit: 'g' }] },
    }
    expect(await request('PUT', root + '/drafts/' + legacyDraftId, { baseRevision: 0, spec: {
      title: 'Старый план без связей', description: '', orderPlan: oldPlan,
    } }, header(session, legacyEventId), remote), 200)
    const originals = () => owner.query('SELECT original,original_hash FROM server_events WHERE event_id=$1', [legacyEventId])
    const oldOriginal = (await originals()).rows
    assert.equal(oldOriginal.length, 1)
    const legacy = expect(await request('POST', root, {
      draftId: legacyDraftId, draftRevision: 1, orderId: legacyOrderId,
    }, header(session), remote), 201)
    expect(await decide(legacy, 'approve'), 409, 'invalid_request')
    // Reproduce an approval already stored by the previous server without modifying the snapshot or original.
    await owner.query("UPDATE production_orders SET status='approved', approved_version_id=current_version_id WHERE id=$1", [legacyOrderId])
    const legacyPath = root + '/' + legacyOrderId
    const oldSnapshot = expect(await request('GET', legacyPath, undefined, tech, remote), 200).versions[0].snapshot
    assert.equal(oldSnapshot.plan.requirements.stageDependencies, undefined)
    const legacyRoute = routeFor(legacy.currentVersionId)
    // Reproduce a historical confirmed root, without modifying the approved snapshot.
    await owner.query('INSERT INTO route_confirmations (org_id,order_id,version_id,author_id) VALUES ($1,$2,$3,$4)',
      [organizationId, legacyOrderId, legacy.currentVersionId, legacy.createdBy])
    await owner.query(`
      INSERT INTO operations (org_id,order_id,order_version_id,id,workshop_id,stage) VALUES ($1,$2,$3,$4,$5,$6)`,
    [organizationId, legacyOrderId, legacy.currentVersionId, legacyRoute.operations[0].operationId, workshopId, stages[0]])
    const issueBeforeLegacy = await issueEffects()
    const legacyDenial = expect(await issue(legacy, legacyRoute.operations[0].operationId), 409, 'version_stale')
    assert.match(legacyDenial.message, /явными зависимостями/)
    assert.deepEqual(await issueEffects(), issueBeforeLegacy)
    const effectsBeforeLegacy = await routeEffects()
    expect(await apply(routeFor(legacy.currentVersionId), header(session), legacyPath + '/route'), 409, 'version_stale')
    assert.deepEqual(await routeEffects(), effectsBeforeLegacy)
    const revisedLegacy = expect(await request('POST', legacyPath + '/versions', {
      baseVersionId: legacy.currentVersionId, reason: 'Уточнение графа', title: oldSnapshot.title, description: '',
      plan: { ...oldSnapshot.plan, requirements: { ...legacyRequirements, stageDependencies: [] } },
    }, header(tech), remote), 200)
    const approvedLegacy = expect(await decide(revisedLegacy, 'approve'), 200)
    const emptyGraph = routeFor(approvedLegacy.currentVersionId)
    emptyGraph.operations[1].predecessorIds = []
    const progressed = expect(await apply(emptyGraph, header(session), legacyPath + '/route'), 200)
    const historicalVersion = progressed.versions.find((version: { versionId: string }) => version.versionId === legacy.currentVersionId)
    assert.deepEqual(historicalVersion.snapshot, oldSnapshot)
    assert.deepEqual(progressed.versions[0].snapshot.plan.requirements.stageDependencies, [])
    assert.deepEqual((await originals()).rows, oldOriginal)
    const beforeEmptyIssue = await routeEffects()
    expect(await issue(approvedLegacy, emptyGraph.operations[0].operationId), 200)
    assert.deepEqual(await routeEffects(), beforeEmptyIssue)

    await routeTest.test('workshop queue orders issued operations by approved priority and stable UUID', async priorityTest => {
      const site = randomUUID()
      await owner.query("INSERT INTO workshops (id,org_id,code) VALUES ($1,$2,'Синтетический участок приоритета')",
        [site, organizationId])
      const target = '/operations?workshopId=' + site
      const fixtures = [
        { id: '00000000-0000-4000-8000-000000000001', priority: 'low' },
        { id: '00000000-0000-4000-8000-000000000003', priority: 'normal' },
        { id: '00000000-0000-4000-8000-000000000002', priority: undefined },
        { id: '00000000-0000-4000-8000-000000000004', priority: 'high' },
      ]
      const planned: Array<{
        operationId: string; orderId: string; versionId: string; workshopId: string; stage: string; status: string;
      }> = []
      for (const { id, priority } of fixtures) {
        const draftId = randomUUID()
        const orderId = randomUUID()
        expect(await request('PUT', root + '/drafts/' + draftId, { baseRevision: 0, spec: {
          title: 'Проверка очереди', description: '',
          orderPlan: { ...oldPlan, priority, requirements: { ...legacyRequirements, stageDependencies: [mandatory] } },
        } }, header(session), remote), 200)
        const submitted = expect(await request('POST', root, { orderId, draftId, draftRevision: 1 },
          header(session), remote), 201)
        const current = expect(await decide(submitted, 'approve'), 200)
        assert.equal(current.versions[0].snapshot.plan.priority, priority ?? 'normal')
        const versionId = current.approvedVersionId
        const proposedRoute = { baseVersionId: versionId, selectedInputs: [], operations: [
          { operationId: id, workshopId: site, stage: stages[0], predecessorIds: [] },
          { operationId: randomUUID(), workshopId: site, stage: stages[1], predecessorIds: [id] },
        ] }
        expect(await apply(proposedRoute, header(session), root + '/' + orderId + '/route'), 200)
        expect(await issue(current, id), 200)
        // A historical fixture represents an approved snapshot saved before priority was populated.
        if (priority === undefined) await owner.query(`
          UPDATE production_order_versions SET snapshot=snapshot #- '{plan,priority}' WHERE id=$1`, [versionId])
        planned.push({ operationId: id, orderId, versionId, workshopId: site, stage: stages[0], status: 'planned' })
      }
      const expected = [planned[3], planned[2], planned[1], planned[0]]
      const login = expect(await androidRequest(await challenge(deviceId, remote), 'Synthetic-Role-operator-Changed',
        'test-operator', deviceKey, organizationId, deviceId, remote), 200)
      const mobile = bearer(login.sessionToken)
      const { employee } = expect(await request('GET', '/me', undefined, mobile, remote), 200)
      expect(await queue(mobile, target), 404)
      expect(await queue(foreign, target), 404)
      expect(await request('PATCH', '/employees/' + employee.employeeId, { workshopIds: [site] }, header(session), remote), 200)
      assert.deepEqual(expect(await queue(mobile, target), 200), expected)
      assert.deepEqual(expect(await queue(session, target), 200), expected)
      expect(await queue(mobile, queuePath), 404)

      await priorityTest.test('supervisor swaps two issued operations once against a fresh workshop revision', async () => {
        const masterLogin = expect(await androidRequest(await challenge(deviceId, remote), 'Synthetic-Role-supervisor-Changed',
          'test-supervisor', deviceKey, organizationId, deviceId, remote), 200)
        const master = bearer(masterLogin.sessionToken)
        const supervisor = expect(await request('GET', '/me', undefined, master, remote), 200).employee
        const setScope = (workshopIds: string[]) =>
          request('PATCH', '/employees/' + supervisor.employeeId, { workshopIds }, header(session), remote)
        const read = await queue(session, target)
        const revision = read.headers['x-queue-revision'] as string
        assert.match(revision, /^[a-f0-9]{64}$/)
        const ranked = '/operations/' + planned[2].operationId + '/queue'
        const reason = 'Проверка перестановки'
        const send = (access: Record<string, string>, token = revision, queueRank = 2) =>
          request('PATCH', ranked, { queueRank, reason }, { ...access, 'x-queue-revision': token }, remote)
        const protectedState = async () => (await owner.query(`
          SELECT
            (SELECT jsonb_agg(v ORDER BY id) FROM production_order_versions v) AS snapshots,
            (SELECT jsonb_agg(i ORDER BY operation_id) FROM operation_issues i) AS issues,
            (SELECT jsonb_agg(a ORDER BY operation_id) FROM operation_assignments a) AS assignments,
            (SELECT jsonb_agg(s ORDER BY id) FROM stock_positions s) AS positions,
            (SELECT count(*) FROM stock_movements) AS movements`)).rows[0]
        const before = await protectedState()
        const beforeRoute = await routeEffects()
        const key = header(master)
        expect(await send(key), 404)
        expect(await send(header(foreign)), 404)
        expect(await send(header(mobile)), 403)
        expect(await setScope([site]), 200)
        assert.deepEqual(expect(await queue(master, target), 200), expected.map((row, index) =>
          ({ ...row, priority: ['high', 'normal', 'normal', 'low'][index] })))
        assert.equal((await queue(master, target)).headers['x-queue-revision'], revision)
        assert.equal((await queue(mobile, target)).headers['x-queue-revision'], undefined)
        assert.equal((await queue(master, target + '&orderId=' + planned[2].orderId)).headers['x-queue-revision'], undefined)
        expect(await send(header(master), revision, 0), 400)

        const otherKey = header(master)
        const replies = await Promise.all([send(key), send(otherKey)])
        const winner = replies.findIndex(response => response.statusCode === 200)
        assert.notEqual(winner, -1)
        assert.deepEqual(expect(replies[winner], 200), planned[2])
        expect(replies[1 - winner], 409, 'version_stale')
        const savedKey = winner === 0 ? key : otherKey
        const reordered = await queue(master, target)
        const fresh = reordered.headers['x-queue-revision'] as string
        assert.notEqual(fresh, revision)
        const swapped = [planned[3], planned[1], planned[2], planned[0]]
        assert.deepEqual(expect(reordered, 200), swapped.map((row, index) =>
          ({ ...row, priority: ['high', 'normal', 'normal', 'low'][index] })))
        assert.deepEqual(expect(await queue(mobile, target), 200), swapped)
        assert.deepEqual(expect(await send(savedKey), 200), planned[2])
        expect(await send(savedKey, fresh), 409, 'idempotency_mismatch')
        expect(await send(header(master)), 409, 'version_stale')
        expect(await setScope(supervisor.workshopIds), 200)
        expect(await send(savedKey), 404)
        assert.deepEqual(await protectedState(), before)
        assert.deepEqual(await routeEffects(), beforeRoute)
        const effects = (await owner.query(`
          SELECT (SELECT count(*) FROM workshop_queue_reorders) AS reorders,
            (SELECT count(*) FROM security_audit WHERE action='workshop_queue_reordered' AND actor_id=$1 AND reason=$2) AS audit,
            (SELECT count(*) FROM command_idempotency WHERE operation='workshop_queue_reorder') AS commands`,
        [supervisor.employeeId, reason])).rows[0]
        assert.deepEqual(effects, { reorders: '1', audit: '1', commands: '1' })
        await assert.rejects(db.query('DELETE FROM workshop_queue_reorders'), { code: '42501' })

        // A changed approved version invalidates a separate command even if it still names an issued operation.
        expect(await setScope([site]), 200)
        const detail = expect(await request('GET', root + '/' + planned[1].orderId, undefined, session, remote), 200)
        const revised = expect(await request('POST', root + '/' + planned[1].orderId + '/versions', {
          baseVersionId: planned[1].versionId, reason: 'Проверка смены версии', title: 'Следующая версия', description: '',
          plan: detail.versions[0].snapshot.plan,
        }, header(tech), remote), 200)
        expect(await decide(revised, 'approve'), 200)
        expect(await send(header(master), fresh, 1), 409, 'version_stale')
        assert.equal((await db.query('SELECT 1 FROM workshop_queue_reorders')).rowCount, 1)
        expect(await setScope(supervisor.workshopIds), 200)
      })

      await priorityTest.test('warehouse web reads saved requests across its organization without writing stock', async () => {
        const login = async (role: string) => webSession(await browserLogin(organizationId, 'test-' + role,
          'Synthetic-Role-' + role + '-Changed', browserOrigin, '192.0.2.18'))
        const warehouse = await login('warehouse')
        const qa = await login('qa')
        const url = '/inventory/material-requests'
        const read = (access?: Record<string, string>) => request('GET', url, undefined, access, remote)
        assert.deepEqual(expect(await read(warehouse), 200), [])

        const workshops = expect(await request('GET', '/workshops', undefined, session, remote), 200)
        const firstSite = workshops.find((row: { workshopId: string }) => row.workshopId === workshopId)
        const secondSite = workshops.find((row: { workshopId: string }) => row.workshopId === site)
        const warehouseScope = (await owner.query(`
          SELECT ew.workshop_id FROM employee_workshops ew
          JOIN employees e ON (e.org_id,e.id)=(ew.org_id,ew.employee_id)
          WHERE (e.org_id,e.login)=($1,'test-warehouse')`, [organizationId])).rows
        assert.equal(warehouseScope.length, 1)
        assert.notEqual(warehouseScope[0].workshop_id, site)
        const secondOperation = planned[0].operationId

        // Seed immutable receipts for two issued operations. This scenario exercises warehouse reading.
        const material = { itemId: requirements.materials[0].itemId, quantity: '8', unit: 'г' }
        for (const [operation, at] of [[first.operationId, '2026-01-01T10:00:00.000Z'],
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
        const foreignWarehouse = webSession(await browserLogin(otherOrg, 'warehouse', foreignPassword, browserOrigin, '192.0.2.18'))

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
          [secondOperation, secondSite.code, '2026-01-01T11:00:00.000Z', [material]],
          [first.operationId, firstSite.code, '2026-01-01T10:00:00.000Z', [material]],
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
        expect(await read(session), 403, 'permission_denied')
        expect(await read(tech), 403, 'permission_denied')
        expect(await read(), 401)
        expect(await request('POST', url, {}, header(warehouse), remote), 404)
        assert.deepEqual(await state(), beforeRead)
      })
    })
  })

})

test('draft signature vectors preserve v1 and cover the canonical v3 plan', () => {
  const legacy: DraftEvent = {
    type: 'draft_saved', envelopeVersion: 1, eventId: 'event', authorId: 'author', deviceId: 'device',
    occurredAt: '2026-01-02T03:04:05Z', dependencies: [], files: [],
    offlineProof: { signedPermit: 'proof', anchorId: 'anchor', elapsedMillis: 0, bootMarker: '7' },
    payload: { draftId: 'draft', baseRevision: 2, spec: { title: 'Тест', description: '"\\\n/',
      projectParameters: { version: 1, notes: 'note' }, proposedItems: [] } },
  }
  const bytes = ['mf-draft-event-v1', '1', 'event', 'draft_saved', 'author', 'device', legacy.occurredAt,
    'proof', 'anchor', '0', '7', '', 'draft', '2', 'Тест', legacy.payload.spec.description, '1', '0', '', '1', 'note',
    'proposedItems', '0']
  assert.deepEqual(signedDraftFields(legacy), Buffer.from(bytes.join('\0'), 'utf8'))
  const next = structuredClone(legacy)
  next.envelopeVersion = 3
  next.payload.spec.orderPlan = { route: { mixing: false }, priority: 'normal', requirements: { construction: 'Тест / "\n' } }
  bytes.splice(0, 2, 'mf-draft-event-v3', '3')
  bytes.push('orderPlan', '{"priority":"normal","requirements":{"construction":"Тест / \\"\\n"},"route":{"mixing":false}}')
  assert.deepEqual(signedDraftFields(next), Buffer.from(bytes.join('\0'), 'utf8'))
})
