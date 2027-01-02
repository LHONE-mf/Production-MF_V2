import assert from 'node:assert/strict'
import { createHash, randomBytes, verify } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { receiptFields } from '../../server/dist/orders/warehouse-transfer-receipts.js'
import { signedEventFields } from '../../server/dist/sync/sync-event.js'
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
// The application can append audit entries but cannot read them.
const owner = new URL(required('C11_TEST_OWNER_URL'))
assert.equal(owner.host, url.host)
assert.equal(owner.pathname, '/c11_specs')
owner.pathname = url.pathname
const verifier = connect(owner.href)
const db = connect(url.href)
const origin = 'https://mf-test.example'
try {
  const { rows: rechecks } = await verifier.query(`
    SELECT to_jsonb(e) AS event,to_jsonb(a) AS audit,to_jsonb(c) AS receipt,to_jsonb(q) AS hold,
      to_jsonb(p) AS position,to_jsonb(m) AS movement,h.step
    FROM production_quality_history h JOIN server_events e USING(org_id,event_id)
    JOIN security_audit a ON a.org_id=e.org_id AND a.action=e.kind AND a.detail->>'eventId'=e.event_id::text
    JOIN command_idempotency c ON c.org_id=e.org_id AND c.operation=e.kind AND c.response->>'eventId'=e.event_id::text
    JOIN quality_holds q ON q.org_id=h.org_id AND q.id::text=h.source->>'holdId'
    JOIN stock_positions p ON (p.org_id,p.id)=(q.org_id,q.position_id)
    JOIN stock_movements m ON (m.org_id,m.position_id)=(p.org_id,p.id)
    WHERE h.org_id=$1 AND h.source->>'conclusion'='negative' AND m.kind='output'
      AND NOT EXISTS (SELECT FROM active_quality_holds x WHERE (x.org_id,x.position_id)=(p.org_id,p.id))
    ORDER BY h.step`, [expected.organizationId])
  assert.deepEqual(rechecks.map(row => row.step), Array.from({ length: 16 }, (_, i) => i))
  assert.equal(new Set(rechecks.map(row => row.movement.id)).size, 1)
  assert.equal(JSON.parse(rechecks.at(-1).event.original).conclusion, 'positive')
  const { rows: reserved } = await verifier.query(`
    SELECT to_jsonb(r) AS reservation,to_jsonb(a) AS authorization,to_jsonb(c) AS receipt,to_jsonb(v) AS version
    FROM reservations r JOIN start_authorizations a ON (a.org_id,a.id)=(r.org_id,r.authorization_id)
    JOIN production_order_versions v ON (v.org_id,v.id)=(a.org_id,a.order_version_id)
    JOIN command_idempotency c ON c.org_id=a.org_id AND c.operation='critical_start'
      AND c.response->>'startAuthorizationId'=a.id::text
    WHERE r.org_id=$1 AND r.position_id=$2 ORDER BY c.request_id`, [expected.organizationId, rechecks[0].position.id])
  assert.equal(reserved.length, 2) // Initial authorization and fresh online revalidation.
  assert.equal(new Set(reserved.map(row => row.reservation.id)).size, 1)
  assert.equal(new Set(reserved.map(row => row.receipt.request_id)).size, 2)
  const [{ reservation, authorization }] = reserved
  assert.deepEqual([reservation.quantity, reservation.remaining, rechecks[0].position.physical_quantity], [1000, 0, 0])
  assert.ok(authorization.used_at)
  const { rows: draws } = await verifier.query(`
    SELECT to_jsonb(m) AS movement,to_jsonb(a) AS action,to_jsonb(e) AS event,to_jsonb(p) AS processing,
      to_jsonb(s) AS audit,to_jsonb(c) AS receipt,to_jsonb(k) AS confirmation
    FROM stock_movements m
    LEFT JOIN physical_actions a ON (a.org_id,a.action_id)=(m.org_id,m.action_id)
    LEFT JOIN server_events e ON (e.org_id,e.event_id)=(a.org_id,a.event_id)
    LEFT JOIN event_processing p ON p.event_id=e.event_id
    LEFT JOIN security_audit s ON s.org_id=e.org_id AND s.action=e.kind AND s.detail->>'eventId'=e.event_id::text
    LEFT JOIN command_idempotency c ON c.org_id=e.org_id AND c.operation=e.kind AND c.request_id::text=e.original::jsonb->>'requestId'
    LEFT JOIN command_idempotency k ON k.org_id=m.org_id AND k.operation='critical_start_confirm'
      AND k.response->>'startAuthorizationId'=$3 AND k.status_code=200
    WHERE m.org_id=$1 AND m.position_id=$2 AND m.kind<>'output'`, [expected.organizationId, reservation.position_id, authorization.id])
  assert.equal(draws.length, 1)
  const [spent] = draws
  assert.deepEqual([spent.movement.kind, spent.movement.quantity, spent.movement.reservation_id, spent.processing.status,
    spent.event.author_id, spent.audit.device_id, spent.receipt.response.movementId, spent.confirmation.response.versionId],
  ['consumption', -1000, reservation.id, 'applied', authorization.employee_id, authorization.device_id,
    spent.movement.id, authorization.order_version_id])
  for (const row of reserved) assert.deepEqual(row.receipt.response.reservationIds, [reservation.id])
  const { rows: density } = await verifier.query(`
    SELECT to_jsonb(e) AS event,to_jsonb(a) AS audit,to_jsonb(c) AS receipt,to_jsonb(m) AS measurement,
      to_jsonb(src) AS original,to_jsonb(r) AS result,to_jsonb(d) AS decision
    FROM server_events e JOIN event_processing ep USING(event_id)
    JOIN security_audit a ON a.org_id=e.org_id AND a.action=e.kind AND a.detail->>'eventId'=e.event_id::text
    JOIN command_idempotency c ON c.org_id=e.org_id AND c.operation=e.kind AND c.response->>'eventId'=e.event_id::text
    JOIN server_events r ON (r.org_id,r.event_id)=(e.org_id,e.dependency_id)
    JOIN server_events d ON d.org_id=e.org_id AND d.kind='production_quality_decided'
      AND lower(d.original::jsonb->>'resultEventId')=r.event_id::text
    JOIN measurements m ON m.org_id=e.org_id AND m.id::text=d.original::jsonb#>>'{checks,0,measurementId}'
    JOIN server_events src ON (src.org_id,src.event_id)=(m.org_id,m.event_id)
    WHERE e.org_id=$1 AND e.kind IN ('density_proposed','density_approved') AND ep.status='applied'
      AND e.original_hash=sha256(convert_to(e.original,'UTF8')) AND src.original_hash=sha256(convert_to(src.original,'UTF8'))
    ORDER BY e.dependency_id,e.kind DESC`, [expected.organizationId])
  assert.equal(density.length, 4)
  for (const { event, decision } of density.filter(row => row.event.kind === 'density_approved')) {
    assert.equal(JSON.parse(decision.original).densityApprovalId, event.event_id)
  }
  const history = root + '/rechecks.json'
  if (phase === 'source') await writeFile(history, JSON.stringify({ rechecks, reserved, draws, density }), { flag: 'wx' })
  else assert.equal(JSON.stringify({ rechecks, reserved, draws, density }), await readFile(history, 'utf8'))
  const { rows: canister } = await db.query(`
    SELECT p.id,p.lot_id,p.handling_unit_id,p.physical_quantity,h.reason,m.kind,m.id AS movement,m.quantity,
      a.action_id,e.event_id,e.author_id,e.device_id,e.original,e.original_hash,
      c.event_id AS confirmation,c.original AS observation,c.original_hash AS observation_hash
    FROM handling_units u JOIN stock_positions p ON (p.org_id,p.handling_unit_id)=(u.org_id,u.id)
    JOIN stock_movements m ON (m.org_id,m.position_id)=(p.org_id,p.id)
    JOIN physical_actions a ON (a.org_id,a.action_id)=(m.org_id,m.action_id)
    JOIN server_events e ON (e.org_id,e.event_id)=(a.org_id,a.event_id)
    LEFT JOIN active_quality_holds h ON (h.org_id,h.position_id)=(p.org_id,p.id)
    LEFT JOIN server_events c ON c.org_id=e.org_id AND c.kind='remaining_confirmed'
      AND c.original::jsonb#>>'{payload,consumptionEventId}'=e.event_id::text
    WHERE u.org_id=$1 AND u.code='IPA-20' ORDER BY m.kind`, [expected.organizationId])
  assert.deepEqual(canister.map(r => [r.kind,r.quantity,r.physical_quantity,r.reason]), [
    ['consumption','-12','8','isolation'], ['inventory_inbound','20','0',null],
    ['warehouse_dispatch','-20','0',null], ['warehouse_transfer_receipt','20','8','isolation'],
  ])
  const [draw] = canister
  assert.deepEqual(draw.observation_hash, hashSecret(draw.observation))
  const observation = JSON.parse(draw.observation)
  assert.deepEqual([observation.authorId, observation.deviceId, observation.payload.handlingUnitId, observation.payload.actualRemaining],
    [draw.author_id, draw.device_id, draw.handling_unit_id, '8'])
  const trace = root + '/canister.json'
  if (phase === 'source') await writeFile(trace, JSON.stringify(canister), { flag: 'wx' })
  else assert.equal(JSON.stringify(canister), await readFile(trace, 'utf8'))
  // Preserve positions with no holds. Joining holds to movements multiplies both histories.
  const { rows: acts } = await db.query('SELECT DISTINCT org_id FROM opening_rows')
  assert.equal(acts.length, 1)
  const org = acts[0].org_id
  const readRows = async sql => (await db.query(sql, [org])).rows
  const opening = {
    rows: await readRows('SELECT * FROM opening_rows WHERE org_id=$1 ORDER BY row_number'),
    events: await readRows(`
      SELECT e.*,ep.status,ep.reason_code
      FROM server_events e JOIN event_processing ep USING(event_id)
      WHERE e.org_id=$1 AND e.kind IN ('opening_staged','opening_inventory','opening_quality_decided',
        'warehouse_dispatch','warehouse_transfer_receipt','quality_hold_recorded','quality_decided') ORDER BY e.kind,e.event_id`),
    damageCommands: (await verifier.query(`
      SELECT c.*,to_jsonb(s) AS audit FROM command_idempotency c
      JOIN security_audit s ON s.org_id=c.org_id AND s.action=c.operation AND s.detail->>'eventId'=c.request_id::text
      WHERE c.org_id=$1 AND c.operation IN ('quality_hold_recorded','quality_decided') ORDER BY c.operation`, [org])).rows,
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
    const conflict = event.kind === 'warehouse_transfer_receipt' && !opening.receipts.some(r => r.action_id === event.event_id)
    assert.equal(event.status, conflict ? 'conflict' : 'applied')
    if (conflict) {
      assert.equal(event.reason_code, 'transfer_already_received')
      assert.ok(!opening.movements.some(m => m.action_id === event.event_id))
    }
    const original = JSON.parse(event.original)
    assert.equal(original.eventId, event.event_id)
    assert.equal(original.authorId, event.author_id)
    const signed = event.kind === 'warehouse_transfer_receipt' ? canonicalJson(original) : event.original
    assert.deepEqual(event.original_hash, hashSecret(signed))
    if (event.kind === 'quality_hold_recorded') {
      const { rows: [device] } = await db.query('SELECT public_key FROM devices WHERE org_id=$1 AND id=$2', [org, event.device_id])
      const { positionId, locationId, quantity, reason, damageRevision } = original.payload
      assert.equal(original.deviceId, event.device_id)
      const fields = [event.kind, event.event_id, event.author_id, event.device_id, positionId, locationId,
        event.dependency_id, quantity, reason, damageRevision]
      assert.ok(verify('sha256', Buffer.from(fields.join('\0')), { key: device.public_key, type: 'spki', format: 'der' },
        Buffer.from(original.deviceSignature, 'base64')))
    }
    if (event.kind === 'warehouse_transfer_receipt') {
      const { rows: [device] } = await db.query('SELECT public_key FROM devices WHERE org_id=$1 AND id=$2', [org, event.device_id])
      assert.equal(original.deviceId, event.device_id)
      assert.ok(verify('sha256', receiptFields(original), { key: device.public_key, type: 'spki', format: 'der' },
        Buffer.from(original.deviceSignature, 'base64')))
    }
  }
  assert.deepEqual(opening.receipts.map(r => {
    const event = opening.events.find(e => e.event_id === r.action_id)
    const credit = opening.movements.find(m => m.action_id === r.action_id)
    const transfer = opening.transfers.find(t => t.id === r.transfer_id)
    const { quantity, damagedQuantity } = JSON.parse(event.original).payload
    assert.deepEqual([credit.position_id, credit.quantity, transfer.sent_quantity], [r.position_id, quantity, '300'])
    return [quantity, damagedQuantity]
  }).sort(), [['298', '0'], ['300', '5']])
  const sent = ['warehouse_dispatch', 'warehouse_dispatch', 'warehouse_transfer_receipt', 'warehouse_transfer_receipt']
  for (const receipt of opening.receipts) {
    const attempts = opening.events.filter(e => e.kind === 'warehouse_transfer_receipt' &&
      JSON.parse(e.original).payload.transferId === receipt.transfer_id)
    assert.equal(attempts.length, 2)
    assert.equal(new Set(attempts.map(e => e.author_id)).size, 2)
    assert.equal(attempts.find(e => e.status === 'applied').event_id, receipt.action_id)
  }
  assert.deepEqual(opening.events.filter(e => e.status === 'applied').map(e => e.kind), ['opening_inventory', 'opening_quality_decided', 'opening_staged', 'quality_decided', 'quality_hold_recorded', ...sent])
  assert.deepEqual(opening.movements.map(m => m.kind), [...Array(4).fill('opening_inventory'), ...sent, 'writeoff'])
  const debit = opening.movements.find(m => m.kind === 'writeoff')
  const decisionEvent = opening.events.find(e => e.kind === 'quality_decided')
  const report = opening.events.find(e => e.kind === 'quality_hold_recorded')
  assert.deepEqual([debit.action_id, debit.quantity, decisionEvent.dependency_id], [decisionEvent.event_id, '-3', report.event_id])
  assert.equal(opening.damageCommands.length, 2)
  for (const e of [report, decisionEvent]) {
    const command = opening.damageCommands.find(c => c.request_id === e.event_id)
    assert.deepEqual([command.operation, command.actor_scope, command.status_code, command.response],
      [e.kind, e.author_id, 200, { eventId: e.event_id, processingStatus: 'applied' }])
    assert.deepEqual([command.audit.actor_id, command.audit.device_id, command.audit.detail],
      [e.author_id, e.device_id, { eventId: e.event_id, sourceId: e.dependency_id, positionId: debit.position_id }])
  }
  assert.equal(opening.positions.find(p => p.id === debit.position_id).physical_quantity, '297')
  assert.deepEqual(await readRows('SELECT quantity,writeoff_id FROM received_damage WHERE org_id=$1 ORDER BY quantity'),
    [{ quantity: '3', writeoff_id: decisionEvent.event_id }, { quantity: '5', writeoff_id: null }])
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
  console.log(phase, 'opening: 3 rows, 9 applied + 2 conflicts, 6 positions, 9 movements, 6 holds, 2 transfers and receipts')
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
    const staff = await db.query("SELECT id,login FROM employees WHERE org_id=$1 AND login IN ('test-qa','chief')", [expected.organizationId])
    const ids = Object.fromEntries(staff.rows.map(row => [row.login, row.id]))
    const inspector = ids['test-qa']
    assert.deepEqual(reports.map(r => [r.attempt, r.program, r.authorId, r.decisionAuthorId, r.conclusion]), [
      [1, 'TEST-PROGRAM', inspector, inspector, 'negative'],
      [2, 'TEST-REPEAT-PROGRAM', inspector, inspector, 'negative'],
      [3, 'TEST-REPEAT-PROGRAM', inspector, ids.chief, 'positive'],
    ])
    const { rows: packages } = await db.query(`
      SELECT u.code,p.id,trim_scale(p.physical_quantity)::text AS quantity,h.reason
      FROM stock_positions p JOIN handling_units u ON (u.org_id,u.id)=(p.org_id,p.handling_unit_id)
      LEFT JOIN active_quality_holds h ON (h.org_id,h.position_id)=(p.org_id,p.id)
      WHERE p.org_id=$1 AND u.code IN ('PICK-DAMAGE','QC-обязательная','QC-later-same-lot') ORDER BY u.code COLLATE "C"`,
    [expected.organizationId])
    assert.deepEqual(packages.map(p => [p.code, p.quantity, p.reason]), [
      ['PICK-DAMAGE', '2', 'warehouse_damage'], ['QC-later-same-lot', '2.5', null], ['QC-обязательная', '2.5', 'isolation'],
    ])
    const { rows: signed } = await db.query(`
      SELECT e.original,e.original_hash,e.author_id,e.device_id,d.public_key,m.id
      FROM server_events e JOIN devices d ON (d.org_id,d.id)=(e.org_id,e.device_id)
      JOIN event_processing ep ON ep.event_id=e.event_id AND ep.status='applied'
      JOIN physical_actions a ON (a.org_id,a.event_id)=(e.org_id,e.event_id)
      JOIN stock_movements m ON (m.org_id,m.action_id)=(a.org_id,a.action_id)
      WHERE e.org_id=$1 AND e.kind='inventory_inbound' AND e.original::jsonb #>> '{payload,lotNumber}'='до-исключения'`,
    [expected.organizationId])
    assert.equal(signed.length, 1)
    const [saved] = signed
    const event = JSON.parse(saved.original)
    assert.deepEqual([event.authorId, event.deviceId], [saved.author_id, saved.device_id])
    assert.deepEqual(saved.original_hash, hashSecret(canonicalJson(event)))
    assert.ok(verify('sha256', signedEventFields(event), { key: saved.public_key, type: 'spki', format: 'der' },
      Buffer.from(event.deviceSignature, 'base64')))
    const history = root + '/incoming-reports.json'
    const evidence = JSON.stringify({ reports, packages, signed })
    if (phase === 'source') await writeFile(history, evidence, { flag: 'wx' })
    else assert.equal(evidence, await readFile(history, 'utf8'))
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
} finally { await Promise.all([db.end(), verifier.end()]) }
