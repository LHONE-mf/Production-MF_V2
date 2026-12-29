import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { request } from 'node:https'
import { fileRecovery } from './c211-t11.files.mjs'
import { buildApp } from '../server/dist/app.js'
import { canonicalJson, connect, hashPassword, hashSecret, migrate } from '../server/dist/db.js'
import { manifestHash } from '../server/dist/sync/private-backups.js'
import { signedDraftFields } from '../server/dist/sync/sync-event.js'

const state = process.argv[2]
assert.match(state, /^\/tmp\/mf-t11\.[a-zA-Z0-9]{8}$/)
// Deliberately collide organization, login and incoming case across the two installations.
const organizationId = randomUUID()
const caseId = randomUUID()
const cleanup = []
function pool(user, database) {
  const db = connect('postgres://' + user + '@localhost/' + database + '?port=5432&host=' + state)
  cleanup.push(() => db.end())
  return db
}

function client(endpoint, ca) {
  return async (method, path, status, headers = {}, body, code) => {
    const response = await new Promise((resolve, reject) => {
      const req = request(endpoint + '/api/v1' + path, {
        method, ca, rejectUnauthorized: true, agent: false,
        headers: { ...(body && { 'Content-Type': 'application/json' }), ...headers },
      }, resolve)
      req.on('error', reject)
      req.setTimeout(5000, () => req.destroy(new Error('T11 HTTPS timeout')))
      req.end(body && JSON.stringify(body))
    })
    let raw = ''
    response.setEncoding('utf8')
    for await (const chunk of response) raw += chunk
    const data = raw && JSON.parse(raw)
    assert.equal(response.statusCode, status, method + ' ' + path.split('?')[0] + ' ' + (data.code ?? ''))
    if (code) assert.equal(data.code, code)
    return { data, headers: response.headers }
  }
}

async function start(admin, environment) {
  const name = 'synthetic_' + environment
  const role = name + '_app'
  const password = randomBytes(24).toString('hex')
  const login = role + ':' + password
  await admin.query('CREATE DATABASE ' + name)
  await admin.query('REVOKE CONNECT ON DATABASE ' + name + ' FROM PUBLIC')
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' CONNECTION LIMIT 10`)
  await admin.query('GRANT CONNECT ON DATABASE ' + name + ' TO ' + role)
  const owner = pool('fixture', name)
  await migrate(owner, environment, role)
  const db = pool(login, name)
  const cert = readFileSync(state + '/' + environment + '.crt')
  const origin = 'https://synthetic-' + environment + '.invalid'
  const options = { db, environment, webOrigin: origin, signingSecret: randomBytes(48),
    https: { key: readFileSync(state + '/' + environment + '.key'), cert, minVersion: 'TLSv1.2' } }
  const app = await buildApp(options)
  const recover = environment === 'test' && fileRecovery(app, caseId, organizationId)
  cleanup.push(() => app.close())
  const endpoint = await app.listen({ host: '127.0.0.1', port: 0 })
  const api = client(endpoint, cert)
  const { data: label } = await api('GET', '/environment', 200)
  assert.equal(label.environment, environment)
  assert.equal(label.instanceId, (await owner.query('SELECT id FROM app_installation')).rows[0].id)
  const accounts = await seed(owner, environment, api, origin)
  const copies = recover && backups(admin, name, login, role, options)
  if (recover) await recover(api, accounts, snapshot, owner, copies)
  return { name, login, owner, options, app, copies, api, origin, label, ...accounts }
}

function backups(admin, name, login, role, options) {
  const destination = state + '/snapshots'
  mkdirSync(destination)
  const env = { PGHOST: state, PGPORT: '5432', PGUSER: 'fixture', PGDATABASE: name, PATH: process.env.PATH }
  const onDatabase = database => (...args) => execFileSync('scripts/c13-server-backup.sh', args, {
    env: { ...env, PGDATABASE: database }, encoding: 'utf8', stdio: 'pipe',
  })
  const backup = onDatabase(name)
  // Failure after pg_dump must not publish a snapshot.
  assert.throws(() => backup('create', destination, state + '/missing-root'), { status: 1, stdout: '' })
  assert.deepEqual(readdirSync(destination), [])

  function capture() {
    const path = backup('create', destination).trim()
    assert.ok(path.startsWith(destination + '/mf-'))
    return path
  }

  async function restore(path) {
    backup('verify', path)
    const target = 'restore_' + randomBytes(8).toString('hex')
    await admin.query('CREATE DATABASE ' + target)
    await admin.query('REVOKE CONNECT ON DATABASE ' + target + ' FROM PUBLIC')
    await admin.query('GRANT CONNECT ON DATABASE ' + target + ' TO ' + role)
    execFileSync('pg_restore', ['--exit-on-error', '--single-transaction', '-d', target, path + '/database.dump'], { env })
    const restored = await buildApp({ ...options, db: pool(login, target) })
    cleanup.push(() => restored.close())
    const url = await restored.listen({ host: '127.0.0.1', port: 0 })
    return { api: client(url, options.https.cert), owner: pool('fixture', target), backup: onDatabase(target) }
  }

  function checkCorruption(path) {
    const damaged = state + '/damaged'
    cpSync(path, damaged, { recursive: true })
    appendFileSync(damaged + '/database.dump', 'corrupt')
    assert.throws(() => backup('verify', damaged), { status: 1 })
  }
  return { capture, restore, checkCorruption, backup, onDatabase, destination }
}

async function seed(owner, environment, api, origin) {
  const chiefId = randomUUID()
  const workshop = randomUUID()
  const locationId = randomUUID()
  const itemId = randomUUID()
  await owner.query('INSERT INTO organizations VALUES ($1,$2)', [organizationId, 'SYNTHETIC ' + environment])
  await owner.query('INSERT INTO workshops VALUES ($1,$2,$3)', [workshop, organizationId, 'T11'])
  await owner.query('INSERT INTO locations(org_id,id,workshop_id,code) VALUES ($1,$2,$3,$4)', [organizationId, locationId, workshop, 'T11'])
  async function account(role, id) {
    const password = randomUUID()
    await owner.query(`INSERT INTO employees(org_id,id,name,login,role,password_hash,must_change_password)
      VALUES ($1,$2,$3,$3,$3,$4,false)`, [organizationId, id, role, await hashPassword(password)])
    if (role !== 'chief') await owner.query('INSERT INTO employee_workshops(org_id,employee_id,workshop_id) VALUES ($1,$2,$3)', [organizationId, id, workshop])
    const credentials = { organizationId, login: role, password }
    const { data, headers } = await api('POST', '/auth/login', 200, { origin }, credentials)
    return { credentials, session: { origin, cookie: headers['set-cookie'][0].split(';')[0], 'x-csrf-token': data.csrfToken } }
  }
  const { credentials, session } = await account('chief', chiefId)
  const authorId = randomUUID()
  const { session: warehouse } = await account('warehouse', authorId)
  const outsider = environment === 'test' && (await account('technologist', randomUUID())).session
  const { session: qa } = await account('qa', randomUUID())
  await owner.query(`INSERT INTO items(org_id,id,sku,name,kind,unit,created_by)
    VALUES ($1,$2,'T11','SYNTHETIC','raw','kg',$3)`, [organizationId, itemId, chiefId])
  await api('POST', '/incoming-quality/items/' + itemId + '/versions', 201, keyed(qa), {
    baseRevision: 0, required: true, program: 'T11', reason: 'SYNTHETIC',
    criteria: [{ field: 'Признак', unit: 'категория', criterion: 'T11', method: 'T11' }],
  })
  await api('POST', '/inventory/receipts', 200, { ...warehouse, 'idempotency-key': caseId }, {
    itemId, positionId: randomUUID(), lotId: randomUUID(), locationId, lotNumber: 'T11', supplier: 'SYNTHETIC',
    quantity: '1', packaging: [{ handlingUnitId: randomUUID(), code: 'T11', kind: 'Пакет', quantity: '1' }],
  })
  const file = '/incoming-quality/cases/' + caseId + '/files/' + randomUUID()
  const bytes = Buffer.from('SYNTHETIC ' + environment)
  const part = { base64: bytes.toString('base64') }
  await api('PUT', file, 200, warehouse, { name: 'T11.txt', mediaType: 'text/plain', sizeBytes: bytes.length,
    sha256: hashSecret(bytes.toString()).toString('hex') })
  await api('PUT', file + '/parts/0', 200, warehouse, part)
  await api('POST', file + '/verify', 200, warehouse, {})
  return { itemId, locationId, chiefId, credentials, session, authorId, outsider, warehouse, qa, file, part }
}

const keyed = headers => ({ ...headers, 'idempotency-key': randomUUID() })
async function mobileAccess({ api, credentials, session, label }) {
  const deviceId = randomUUID()
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  await api('POST', '/devices', 201, keyed({}), {
    organizationId, deviceId, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  })
  const path = '/devices/' + deviceId
  await api('POST', path + '/decision', 200, keyed(session), { status: 'approved', reason: 'SYNTHETIC' })
  const challenge = path + '/challenge'
  const { data: { challengeId, nonce } } = await api('POST', challenge, 200, {}, {})
  const { data: { sessionToken } } = await api('POST', '/auth/login', 200, {}, {
    ...credentials, deviceId, challengeId, deviceSignature: sign('sha256', Buffer.from(nonce, 'base64url'), privateKey).toString('base64'),
  })
  const mobile = { authorization: 'Bearer ' + sessionToken }
  const bootMarker = '42'
  const { data: permit } = await api('POST', '/auth/offline-permit', 200, keyed(mobile), { bootMarker })
  assert.equal(permit.environment, label.environment)
  assert.equal(permit.instanceId, label.instanceId)
  function signedDraft() {
    const event = {
      envelopeVersion: 1, type: 'draft_saved', eventId: randomUUID(), authorId: permit.authorId, deviceId,
      occurredAt: permit.issuedAt, dependencies: [], files: [],
      offlineProof: { signedPermit: permit.signedPermit, anchorId: permit.permitId, bootMarker, elapsedMillis: 0 },
      payload: { draftId: randomUUID(), baseRevision: 0, spec: { title: 'T11', description: 'SYNTHETIC' } },
    }
    event.deviceSignature = sign('sha256', signedDraftFields(event), privateKey).toString('base64')
    return event
  }
  const delivery = { authorization: 'Bearer draft-delivery.' + permit.signedPermit }
  const { data: { cursor } } = await api('GET', '/sync/critical', 200, mobile)
  return { challenge, mobile, delivery, event: signedDraft(), signedDraft, cursor }
}

// Compare every public table, including bytea chunks, without printing personal tokens or hashes of passwords.
async function snapshot(owner, excludedDenial = null) {
  const { rows } = await owner.query("SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname='public'")
  const tables = {}
  for (const { name } of rows) {
    const audit = name === 'security_audit'
    const result = await owner.query(`SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS digest
      FROM public.${name} t ${audit ? 'WHERE id IS DISTINCT FROM $1' : ''} ORDER BY digest`, audit ? [excludedDenial] : [])
    tables[name] = result.rows.map(row => row.digest)
  }
  return tables
}

async function savePending(api, mobile, event) {
  const archive = { sourceDeviceId: event.deviceId, originals: [JSON.stringify(event)],
    queue: [{ eventId: event.eventId, state: 'pending' }], files: [] }
  const backup = '/sync/private-backups/' + event.eventId
  await api('PUT', backup, 200, mobile, { ...archive, events: [event], formatVersion: 1,
    manifestSha256: manifestHash(archive).toString('hex') })
  assert.ok((await api('GET', backup, 200, mobile)).data.originals[0] === archive.originals[0])
  return backup
}

async function ownControls(profile, access) {
  const { api, session, qa, file, part } = profile
  const { mobile, cursor, delivery, event } = access
  assert.equal((await api('GET', '/auth/session', 200, session)).data.status, 'active')
  await api('GET', '/me', 200, mobile)
  assert.deepEqual((await api('GET', file + '/parts/0', 200, qa)).data, part)
  await api('GET', '/sync/critical?cursor=' + encodeURIComponent(cursor), 200, mobile)
  await api('POST', '/sync/ack', 204, mobile, { stream: 'critical', cursor })
  await savePending(api, mobile, event)
  const received = (await api('POST', '/sync/events', 202, delivery, event)).data
  assert.equal(received.processingStatus, 'received')
  assert.ok(!('originalSha256' in received))
  const applied = (await api('POST', '/sync/events', 200, delivery, event)).data
  assert.equal(applied.processingStatus, 'applied')
  const path = '/sync/events/' + event.eventId + '?original=sha256'
  const before = await snapshot(profile.owner)
  await api('GET', path, 200, mobile) // discard the first response
  const proof = await api('GET', path, 200, mobile)
  assert.equal(proof.headers['cache-control'], 'no-store')
  assert.deepEqual(proof.data, { ...applied, originalSha256: hashSecret(canonicalJson(event)).toString('hex') })
  await api('GET', path, 403, session)
  await api('GET', path, 403, delivery)
  assert.deepEqual(await snapshot(profile.owner), before)
  await api('GET', '/sync/events/' + event.eventId, 200, mobile)
  await api('GET', '/production-orders/drafts/' + event.payload.draftId, 200, mobile)
}

async function maintenance(test, { signedDraft, delivery, mobile }) {
  const { app, api, owner, copies, options, warehouse, itemId, locationId } = test
  const event = signedDraft()
  const { eventId } = event
  const original = JSON.stringify(event)
  const backup = await savePending(api, mobile, event)
  const send = (request, status) => request('POST', '/sync/events', status, delivery, JSON.parse(original))
  const key = keyed(warehouse)
  const receipt = { itemId, positionId: randomUUID(), lotId: randomUUID(), locationId, lotNumber: 'T17',
    supplier: 'SYNTHETIC', quantity: '1', packaging: [{ handlingUnitId: randomUUID(), code: 'T17', kind: 'Пакет', quantity: '1' }] }
  const receive = request => request('POST', '/inventory/receipts', 200, key, receipt)

  await app.close()
  const point = await snapshot(owner)
  await assert.rejects(receive(api), { code: 'ECONNREFUSED' })
  const { rows: [{ id, sync_epoch }] } = await owner.query('SELECT id, sync_epoch FROM app_installation')
  const evidence = path => ['preflight', path, hashSecret(readFileSync(path + '/SHA256SUMS')).toString('hex'), id, sync_epoch]
  const pathToCopy = copies.capture()
  const args = evidence(pathToCopy)
  await assert.rejects(send(api, 202), { code: 'ECONNREFUSED' })
  const compare = () => copies.backup(...args)
  const match = { status: 3, stdout: 'Test snapshot matches only. Rollback NOT authorized.\n', stderr: '' }
  const mismatch = { status: 1, stderr: 'Source differs from backup\n' }
  assert.throws(compare, match)
  for (const [index, value] of [[2, '0'.repeat(64)], [3, randomUUID()], [4, randomUUID()], [4, '']]) {
    assert.throws(() => copies.backup(...args.with(index, value)), { status: 1, stdout: '' })
  }
  assert.throws(() => copies.onDatabase('unavailable')(...args), { status: 2, stdout: '' })
  mkdirSync(state + '/external')
  const external = copies.backup('create', copies.destination, state + '/external').trim()
  assert.throws(() => copies.backup(...evidence(external)), { status: 1, stdout: '' })
  const old = await copies.restore(pathToCopy)
  // Same installation and epoch, even identical rows, but a different database.
  assert.throws(() => old.backup(...args), mismatch)
  assert.deepEqual(await snapshot(old.owner), point)
  assert.deepEqual(await snapshot(owner), point)
  assert.deepEqual((await old.api('GET', test.file + '/parts/0', 200, test.qa)).data, test.part)

  const pending = (await old.api('GET', backup, 200, mobile)).data
  assert.deepEqual(pending.originals, [original])
  assert.deepEqual(pending.queue, [{ eventId, state: 'pending' }])

  // Only damage a separate disposable copy. Keep the original point for the ID checks below.
  const control = await copies.restore(pathToCopy)
  const controlArgs = evidence(control.backup('create', copies.destination).trim())
  assert.throws(() => control.backup(...controlArgs), match)
  const changed = await control.owner.query("UPDATE server_events SET original=original || ' ' WHERE event_id=$1", [caseId])
  assert.equal(changed.rowCount, 1)
  assert.throws(() => control.backup(...controlArgs), mismatch)
  assert.throws(compare, match)

  const reopened = await buildApp(options)
  cleanup.push(() => reopened.close())
  const live = client(await reopened.listen({ host: '127.0.0.1', port: 0 }), options.https.cert)
  assert.equal((await receive(live)).data.processingStatus, 'applied')
  assert.throws(compare, mismatch)
  assert.equal((await send(live, 202)).data.processingStatus, 'received')
  assert.throws(compare, mismatch)
  assert.equal((await send(live, 200)).data.processingStatus, 'applied')
  const path = '/sync/events/' + eventId + '?original=sha256'
  const proof = await live('GET', path, 200, mobile)
  assert.equal(proof.data.originalSha256, hashSecret(canonicalJson(event)).toString('hex'))
  await old.api('GET', path, 404, mobile, undefined, 'not_found')
  const accepted = db => db.query('SELECT event_id FROM server_events WHERE event_id IN ($1,$2)', [key['idempotency-key'], eventId])
  assert.equal((await accepted(owner)).rowCount, 2)
  assert.equal((await accepted(old.owner)).rowCount, 0)
  assert.throws(compare, mismatch)
  console.log('SYNTHETIC T17 PASS preflight: match only, wrong DB, ID, epoch, manifest, missing DB, external files, changed original, stale point')
  console.log('SYNTHETIC T17 PASS closed HTTPS, restored point, reopened receipt and signed draft missing from old copy', eventId)
}

async function cross(source, target, foreign, local) {
  const { api, owner, origin, qa, warehouse } = target
  const before = await snapshot(owner)
  await assert.rejects(pool(source.login, target.name).query('SELECT 1'), { code: '42501' })
  await assert.rejects(buildApp({ ...target.options, db: source.options.db }), /different environment/)
  await api('GET', '/auth/session', 401, { ...source.session, origin }, undefined, 'authentication_required')
  await api('GET', '/me', 401, foreign.mobile, undefined, 'authentication_required')
  await api('POST', foreign.challenge, 403, {}, {}, 'device_not_approved')
  await api('POST', '/sync/events', 403, foreign.delivery, foreign.event, 'invalid_offline_proof')
  await api('GET', '/sync/critical?cursor=' + encodeURIComponent(foreign.cursor), 409, local.mobile, undefined, 'snapshot_required')
  await api('POST', '/sync/ack', 409, local.mobile, { stream: 'critical', cursor: foreign.cursor }, 'snapshot_required')
  await api('GET', '/sync/private-backups/' + foreign.event.eventId, 404, local.mobile, undefined, 'not_found')
  await api('GET', '/sync/events/' + foreign.event.eventId, 404, local.mobile, undefined, 'not_found')
  await api('GET', '/production-orders/drafts/' + foreign.event.payload.draftId, 404, local.mobile, undefined, 'not_found')
  await api('GET', source.file + '/parts/0', 404, qa, undefined, 'not_found')
  await api('PUT', source.file + '/parts/0', 404, warehouse, target.part, 'not_found')
  assert.deepEqual(await snapshot(owner), before)

  await api('POST', '/auth/login', 401, { origin }, source.credentials, 'authentication_required')
  const { rows } = await owner.query(`SELECT id, org_id, employee_id, reason, actor_id, device_id, detail
    FROM security_audit WHERE action='login_denied'`)
  assert.equal(rows.length, 1)
  const { id, ...denial } = rows[0]
  assert.deepEqual(denial, { org_id: organizationId, employee_id: target.chiefId, reason: 'credentials',
    actor_id: null, device_id: null, detail: {} })
  assert.deepEqual(await snapshot(owner, id), before)
  console.log('SYNTHETIC', source.name, '->', target.name, 'PASS DSN, role, cookie, bearer, device, permit, event, draft, backup, cursor/ACK, file read/write, password, only login_denied')
}

try {
  const admin = pool('fixture', 'postgres')
  const test = await start(admin, 'test')
  const production = await start(admin, 'production')
  assert.notEqual(test.label.instanceId, production.label.instanceId)
  const a = await mobileAccess(test)
  const b = await mobileAccess(production)
  await ownControls(test, a)
  await ownControls(production, b)
  const testBefore = await snapshot(test.owner)
  await cross(test, production, a, b)
  assert.deepEqual(await snapshot(test.owner), testBefore)
  const productionBefore = await snapshot(production.owner)
  await cross(production, test, b, a)
  assert.deepEqual(await snapshot(production.owner), productionBefore)
  // Two challenges already used per profile. Exhaust only Test's 30/minute bucket.
  for (let i = 2; i < 30; i++) await test.api('POST', b.challenge, 403, {}, {}, 'device_not_approved')
  await test.api('POST', a.challenge, 429, {}, {}, 'rate_limited')
  await production.api('POST', b.challenge, 200, {}, {})
  const path = '/sync/events/' + b.event.eventId + '?original=sha256'
  const other = await mobileAccess(production)
  await production.api('GET', path, 404, other.mobile)
  await production.owner.query("UPDATE sessions SET expires_at=now() WHERE device_id=$1", [b.event.deviceId])
  await production.api('GET', path, 401, b.mobile)
  console.log('SYNTHETIC T11 PASS local controls, labels, independent challenge limits')
  await maintenance(test, a)
} finally {
  for (const close of cleanup.reverse()) await close()
}
