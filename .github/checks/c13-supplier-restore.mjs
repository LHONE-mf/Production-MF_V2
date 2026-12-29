import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { buildApp } from '../../server/dist/app.js'
import { canonicalJson, connect, hashSecret, required } from '../../server/dist/db.js'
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
  // Preserve positions with no holds. Joining holds to movements multiplies both histories.
  const { rows: acts } = await db.query('SELECT DISTINCT org_id FROM opening_rows')
  assert.equal(acts.length, 1)
  const org = acts[0].org_id
  const readRows = async sql => (await db.query(sql, [org])).rows
  const opening = {
    rows: await readRows('SELECT * FROM opening_rows WHERE org_id=$1 ORDER BY row_number'),
    events: await readRows(`
      SELECT e.*,ep.status
      FROM server_events e JOIN event_processing ep USING(event_id)
      WHERE e.org_id=$1 AND e.kind IN ('opening_staged','opening_inventory','opening_quality_decided',
        'warehouse_dispatch','warehouse_transfer_receipt') ORDER BY e.kind,e.event_id`),
    positions: await readRows(`
      SELECT p.*,to_jsonb(u) AS package,to_jsonb(l) AS lot FROM opening_rows r
      JOIN lots l ON (l.org_id,l.id)=(r.org_id,r.lot_id)
      JOIN stock_positions p ON (p.org_id,p.lot_id)=(r.org_id,r.lot_id)
      JOIN handling_units u ON (u.org_id,u.lot_id,u.id)=(p.org_id,p.lot_id,p.handling_unit_id)
      WHERE r.org_id=$1 ORDER BY p.id`),
    movements: await readRows(`
      SELECT m.*,to_jsonb(a) AS action FROM opening_rows r JOIN stock_positions p USING(org_id,lot_id)
      JOIN stock_movements m ON (m.org_id,m.position_id)=(p.org_id,p.id)
      JOIN physical_actions a ON (a.org_id,a.action_id)=(m.org_id,m.action_id)
      WHERE r.org_id=$1 ORDER BY m.kind,m.id`),
    holds: await readRows(`
      SELECT h.*,r.row_number,EXISTS (SELECT FROM transferable_quality_holds t WHERE t.id=h.id) AS active
      FROM opening_rows r JOIN stock_positions p USING(org_id,lot_id)
      JOIN quality_holds h ON (h.org_id,h.position_id)=(p.org_id,p.id)
      WHERE r.org_id=$1 ORDER BY r.row_number,h.reason,h.id`),
    transfers: await readRows('SELECT * FROM transfers WHERE org_id=$1 ORDER BY id'),
    receipts: await readRows('SELECT * FROM warehouse_transfer_receipts WHERE org_id=$1 ORDER BY transfer_id'),
  }
  assert.equal(opening.rows.length, 3)
  assert.equal(opening.positions.length, 6)
  assert.equal(opening.transfers.length, 2)
  assert.equal(opening.receipts.length, 2)
  for (const event of opening.events) {
    assert.equal(event.status, 'applied')
    const original = JSON.parse(event.original)
    assert.equal(original.eventId, event.event_id)
    assert.equal(original.authorId, event.author_id)
    const signed = event.kind === 'warehouse_transfer_receipt' ? canonicalJson(original) : event.original
    assert.deepEqual(event.original_hash, hashSecret(signed))
  }
  const sent = ['warehouse_dispatch', 'warehouse_dispatch', 'warehouse_transfer_receipt', 'warehouse_transfer_receipt']
  assert.deepEqual(opening.events.map(e => e.kind), ['opening_inventory', 'opening_quality_decided', 'opening_staged', ...sent])
  assert.deepEqual(opening.movements.map(m => m.kind), [...Array(4).fill('opening_inventory'), ...sent])
  assert.deepEqual(opening.holds.map(h => [h.row_number, h.reason, h.active]), [
    [1, 'isolation', true], [1, 'isolation', true],
    [1, 'opening_unverified', false], [1, 'opening_unverified', false],
    [2, 'opening_blocked', true], [3, 'opening_unverified', true],
  ])
  const decision = JSON.parse(opening.events.find(e => e.kind === 'opening_quality_decided').original).payload
  assert.equal(decision.lotId, opening.rows[0].lot_id)
  assert.deepEqual(decision.holdIds, opening.holds.filter(h => !h.active).map(h => h.id))
  const snapshot = root + '/opening.json'
  const serialized = JSON.stringify(opening)
  if (phase === 'source') await writeFile(snapshot, serialized, { flag: 'wx' })
  else assert.equal(serialized, await readFile(snapshot, 'utf8'))
  console.log(phase, 'opening: 3 rows, 7 events, 6 positions, 8 movements, 6 holds, 2 transfers and receipts')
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
