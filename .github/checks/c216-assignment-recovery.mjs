import assert from 'node:assert/strict'
import { testDevice } from './c216-test-device.mjs'
import { readFileSync, writeFileSync } from 'node:fs'

const [phase, stateDir] = process.argv.slice(2)
const origin = process.env.WEB_ORIGIN
assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/)
assert.equal(process.env.APP_ENV, 'test')
const ca = readFileSync(process.env.TLS_CERT_FILE)
const read = name => JSON.parse(readFileSync(stateDir + '/' + name + '.json', 'utf8'))
const save = (name, value) => writeFileSync(stateDir + '/' + name + '.json', JSON.stringify(value), { mode: 0o600 })
const fixture = read('fixture')
const { rest, chiefLogin, enroll, headersWithKey } = testDevice(origin, { ca })
const target = '/operations/' + fixture.operation + '/assignment'
const queue = '/operations?workshopId=' + fixture.source
const personal = '/operations/my-assignments?workshopId=' + fixture.source

if (phase === 'initial') {
  const { first } = fixture
  const chief = await chiefLogin(fixture)
  const foreign = await chiefLogin(read('foreign'))
  const login = await enroll(fixture, chief)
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
