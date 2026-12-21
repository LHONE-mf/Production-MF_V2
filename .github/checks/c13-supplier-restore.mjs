import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { buildApp } from '../../server/dist/app.js'
import { connect, required } from '../../server/dist/db.js'
import { openWarehouseScenarioApp } from '../../server/dist/orders/warehouse-request-scenario.js'

// The protected source of downloads is file_chunks. files.tar holds the uploader's input.
const phase = process.argv[2]
const root = required('C13_TEST_DIR')
const expected = JSON.parse(await readFile(root + '/expected.json', 'utf8'))
assert.ok(['source', 'restored'].includes(phase))
assert.ok(required('C218_TEST_TLS_DIR'))
const url = new URL(required('C11_TEST_APP_URL'))
assert.equal(url.hostname, 'localhost')
assert.equal(url.username, 'c11_app')
assert.equal(url.pathname, '/c11_specs')
if (phase === 'restored') url.pathname = '/c13_restored'
const db = connect(url.href)
const origin = 'https://mf-test.example'
try {
  const { app, warehouseScenarioRequest: request } = await openWarehouseScenarioApp(https =>
    buildApp({ db, https, webOrigin: origin, environment: 'test', signingSecret: randomBytes(32) }))
  try {
    async function login(organizationId, login, password) {
      const result = await request('POST', '/auth/login', { origin }, { organizationId, login, password })
      assert.equal(result.statusCode, 200)
      return { origin, cookie: result.headers['set-cookie'][0].split(';')[0] }
    }
    const qa = await login(expected.organizationId, 'test-qa', 'Synthetic-Role-qa-Changed')
    const foreign = await login(expected.otherOrg, 'chief', 'Other-Chiefs-Passphrase')
    const path = '/incoming-quality/cases/' + expected.caseId
    const part = path + '/files/' + expected.verified.fileId + '/parts/0'
    async function read(segment) {
      const response = await request('GET', segment, qa)
      assert.equal(response.statusCode, 200)
      return response.json()
    }
    const { files } = await read(path + '/files')
    assert.deepEqual(files, [expected.verified])
    const { reports } = await read(path)
    assert.deepEqual(reports.find(r => r.reportId === expected.reportId).fileIds, [expected.verified.fileId])
    const bytes = await readFile(root + '/' + phase + '/test.txt')
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.verified.sha256)
    assert.deepEqual(Buffer.from((await read(part)).base64, 'base64'), bytes)
    const hidden = await request('GET', part, foreign)
    assert.equal(hidden.statusCode, 404)
    assert.equal(hidden.json().code, 'not_found')
    assert.equal(hidden.json().base64, undefined)
    console.log(phase, 'supplier file: HTTPS metadata, report, author, digest and bytes matched, other organization 404')
  } finally { await app.close() }
} finally { await db.end() }
