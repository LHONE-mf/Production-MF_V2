import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'

const [phase, stateDir] = process.argv.slice(2)
const origin = process.env.WEB_ORIGIN
assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/)
assert.equal(process.env.APP_ENV, 'test')
const ca = readFileSync(process.env.TLS_CERT_FILE)
const read = name => JSON.parse(readFileSync(stateDir + '/' + name + '.json', 'utf8'))
const save = (name, value) => writeFileSync(stateDir + '/' + name + '.json', JSON.stringify(value), { mode: 0o600 })
const fixture = read('fixture')
const headersWithKey = headers => ({ ...headers, 'Idempotency-Key': randomUUID() })
const target = '/operations/' + fixture.operation + '/assignment'
const queue = '/operations?workshopId=' + fixture.source
const personal = '/operations/my-assignments?workshopId=' + fixture.source

function rest(method, path, status, headers = {}, payload) {
  return new Promise((resolve, reject) => {
    const req = request(origin + '/api/v1' + path, {
      method, ca, headers: { Origin: origin, ...(payload && { 'Content-Type': 'application/json' }), ...headers },
    }, res => {
      res.setEncoding('utf8')
      let raw = ''
      res.on('data', text => { raw += text })
      res.on('error', reject)
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, status, method + ' ' + path + ' returned ' + res.statusCode)
          resolve({ body: raw && JSON.parse(raw), raw, headers: res.headers })
        } catch (error) {
          reject(error)
        }
      })
    })
    req.setTimeout(5000, () => req.destroy(new Error('HTTPS request timed out')))
    req.on('error', reject)
    req.end(payload && JSON.stringify(payload))
  })
}

async function chiefLogin({ organizationId, password }) {
  const result = await rest('POST', '/auth/login', 200, {}, { organizationId, login: 'queue-chief', password })
  return { cookie: result.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': result.body.csrfToken }
}

if (phase === 'initial') {
  const { organizationId, password, first } = fixture
  const chief = await chiefLogin(fixture)
  const foreign = await chiefLogin(read('foreign'))
  const deviceId = randomUUID()
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  await rest('POST', '/devices', 201, headersWithKey({}),
    { organizationId, deviceId, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') })
  await rest('POST', '/devices/' + deviceId + '/decision', 200, headersWithKey(chief),
    { status: 'approved', reason: 'Synthetic recovery test' })
  async function login(account) {
    const { body: { challengeId, nonce } } = await rest('POST', '/devices/' + deviceId + '/challenge', 200, {}, {})
    const { body: { sessionToken } } = await rest('POST', '/auth/login', 200, {}, {
      organizationId, deviceId, challengeId, login: account, password,
      deviceSignature: sign('sha256', Buffer.from(nonce, 'base64url'), privateKey).toString('base64'),
    })
    return { authorization: 'Bearer ' + sessionToken }
  }
  const a = await login('queue-a')
  const b = await login('queue-b')
  const { body: { employee } } = await rest('GET', '/me', 200, b)
  const primary = { employeeId: first, reason: 'Synthetic initial assignment' }
  const primaryHeaders = headersWithKey(chief)
  await rest('POST', target, 200, primaryHeaders, primary)
  const initial = await rest('POST', target, 200, primaryHeaders, primary)
  save('sessions', { chief, foreign, a, b, primary, primaryHeaders, primaryReceipt: initial.raw,
    replacement: { employeeId: employee.employeeId, baseRevision: 1 }, replacementHeaders: headersWithKey(chief),
    queueRows: (await rest('GET', queue, 200, a)).body })
}

const state = read('sessions')
if (phase === 'accept') {
  assert.deepEqual((await rest('GET', target, 200, state.chief)).body, { employeeId: fixture.first, revision: 1 })
  const accepted = await rest('PATCH', target, 200, state.replacementHeaders, state.replacement)
  assert.equal(accepted.body.revision, 2)
  assert.equal(accepted.body.employeeId, state.replacement.employeeId)
  const replay = await rest('PATCH', target, 200, state.replacementHeaders, state.replacement)
  assert.deepEqual(replay.body, accepted.body)
  save('accepted', { receipt: replay.raw })
} else if (phase === 'recovery') {
  await rest('PATCH', target, 404, state.replacementHeaders, state.replacement)
} else if (phase === 'resume') {
  assert.equal((await rest('PATCH', target, 200, state.replacementHeaders, state.replacement)).raw, read('accepted').receipt)
} else {
  assert.ok(phase === 'initial' || phase === 'before')
}

const replaced = ['accept', 'recovery', 'resume'].includes(phase)
assert.equal((await rest('POST', target, 200, state.primaryHeaders, state.primary)).raw, state.primaryReceipt)
assert.deepEqual((await rest('GET', personal, 200, state.a)).body, replaced ? [] : [fixture.operation])
assert.deepEqual((await rest('GET', personal, 200, state.b)).body, replaced ? [fixture.operation] : [])
assert.deepEqual((await rest('GET', queue, 200, state.a)).body, state.queueRows)
assert.deepEqual((await rest('GET', queue, 200, state.b)).body, state.queueRows)
await rest('GET', queue, 404, state.foreign)
await rest('GET', '/operations/my-assignments?workshopId=' + fixture.empty, 404, state.b)
if (replaced) {
  assert.deepEqual((await rest('GET', target, 200, state.chief)).body, { employeeId: state.replacement.employeeId, revision: 2 })
}
console.log('Assignment recovery HTTPS: ' + phase)
