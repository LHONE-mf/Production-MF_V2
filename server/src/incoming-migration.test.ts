import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import { bootstrap, connect, hashSecret, migrate, required, transaction } from './db.js'

test('upgrades through 045 preserve assignments, orders, stock and originals without binding existing locations', async t => {
  const owner = connect(required('C213_TEST_UPGRADE_OWNER_URL'))
  const runtime = connect(required('C213_TEST_UPGRADE_APP_URL'))
  t.after(async () => { await owner.end(); await runtime.end() })
  const role = required('APP_DB_ROLE')
  const installation = randomUUID()
  const dir = new URL('../migrations/', import.meta.url)
  const baseline = (await readdir(dir)).filter(name => /^00[1-6]_/.test(name)).sort()
  assert.equal(baseline.length, 6)
  await transaction(owner, async tx => {
    await tx.query(`CREATE TABLE c11_migrations
      (filename text PRIMARY KEY, checksum bytea NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`)
    for (const file of baseline) {
      const sql = await readFile(new URL(file, dir), 'utf8')
      await tx.query(sql)
      await tx.query('INSERT INTO c11_migrations (filename,checksum) VALUES ($1,$2)', [file, hashSecret(sql)])
    }
    await tx.query("INSERT INTO app_installation (singleton,environment,id) VALUES (true,'test',$1)", [installation])
  })

  const { organizationId: org, login } = await bootstrap(owner, 'test', 'Synthetic migration', 'chief', 'Migration CI', ['A'])
  const actor = (await owner.query('SELECT id FROM employees WHERE org_id=$1 AND login=$2', [org, login])).rows[0].id
  const workshop = (await owner.query('SELECT id FROM workshops WHERE org_id=$1', [org])).rows[0].id
  const location = randomUUID()
  const item = randomUUID()
  await owner.query("INSERT INTO items (org_id,id,sku,name,kind,unit,created_by) VALUES ($1,$2,'TEST','Material','raw','g',$3)",
    [org, item, actor])
  await owner.query("INSERT INTO locations (org_id,id,workshop_id,code) VALUES ($1,$2,$3,'Shelf')", [org, location, workshop])
  const figures = []
  for (const required of [true, false]) {
    const [event, action, lot, position, packaging, movement] = Array.from({ length: 6 }, () => randomUUID())
    const original = JSON.stringify({ type: 'inventory_inbound', envelopeVersion: 1,
      eventId: event, authorId: actor, payload: { inputCheckRequired: required }, physicalActionId: action }, null, 2)
    const checksum = hashSecret(original)
    await transaction(owner, async tx => {
      await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,original,original_hash,scope_revision,kind)
        VALUES ($1,$2,$3,$4,$5,0,'inventory_inbound')`, [org, event, actor, original, checksum])
      await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [event])
      await tx.query(`INSERT INTO lots (org_id,id,item_id,number,manufacturer,input_check_required,created_event_id)
        VALUES ($1,$2,$3,$4,'TEST',$5,$6)`, [org, lot, item, required ? 'required' : 'ordinary', required, event])
      await tx.query("INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,$4,'Bag')", [org, packaging, lot, packaging])
      await tx.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
        VALUES ($1,$2,$3,$4,$5,5)`, [org, position, lot, packaging, location])
      await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)', [org, action, event, checksum])
      await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,supplier,arrived_at)
        VALUES ($1,$2,$3,$4,'inventory_inbound',5,'TEST','2026-01-02T03:04:05Z')`, [org, movement, position, action])
    })
    figures.push({ required, event, action, lot, position, original, checksum })
  }
  const files = await readdir(dir)
  const previousMigrations = files.filter(name => /^00[78]_/.test(name)).sort()
  assert.equal(previousMigrations.length, 2)
  const initialDraft = randomUUID()
  const draftEvent = randomUUID()
  const order = randomUUID()
  const version = randomUUID()
  const snapshot = { title: 'Утверждённая версия до обновления', plan: {} }
  const draftSpec = { title: '', description: 'Существующий черновик', projectParameters: { version: 1, notes: 'Оригинал' } }
  const draftOriginal = JSON.stringify({ envelopeVersion: 1, eventId: draftEvent, type: 'draft_saved',
    authorId: actor, payload: { draftId: initialDraft, baseRevision: 0, spec: draftSpec } }, null, 2)
  await transaction(owner, async tx => {
    await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,draft_id,original,original_hash,scope_revision,kind)
      VALUES ($1,$2,$3,$4,$5,$6,0,'draft_saved')`, [org, draftEvent, actor, initialDraft, draftOriginal, hashSecret(draftOriginal)])
    await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [draftEvent])
    await tx.query(`INSERT INTO production_order_drafts (org_id,id,owner_id,revision,spec,updated_at,event_id)
      VALUES ($1,$2,$3,1,$4,clock_timestamp(),$5)`, [org, initialDraft, actor, draftSpec, draftEvent])
    for (const filename of previousMigrations) {
      const sql = await readFile(new URL(filename, dir), 'utf8')
      await tx.query(sql)
      await tx.query('INSERT INTO c11_migrations (filename,checksum) VALUES ($1,$2)', [filename, hashSecret(sql)])
    }
    await tx.query('INSERT INTO server_changes VALUES ($1,$2,1,$3,1,$4)', [org, actor, initialDraft, draftSpec])
    await tx.query(`
      INSERT INTO production_orders (org_id,id,number,draft_id,draft_revision,created_by,source,status)
      VALUES ($1,$2,1,$3,1,$4,'experimental','submitted')`, [org, order, initialDraft, actor])
    await tx.query(`
      INSERT INTO production_order_versions (org_id,order_id,id,version,proposal,author_id,reason,snapshot)
      VALUES ($1,$2,$3,1,false,$4,'Учебная версия',$5)`, [org, order, version, actor, snapshot])
    await tx.query("UPDATE production_orders SET status='approved',current_version_id=$2,approved_version_id=$2 WHERE id=$1", [order, version])
    await tx.query(`
      INSERT INTO order_decisions (org_id,order_id,version_id,action,reason,author_id)
      VALUES ($1,$2,$3,'force_approve','Учебное решение',$4)`, [org, order, version, actor])
  })
  const routeFile = '009_route_confirmation.sql'
  const plannedOperation = randomUUID()
  const crewOperation = randomUUID()
  await transaction(owner, async tx => {
    const sql = await readFile(new URL(routeFile, dir), 'utf8')
    await tx.query(sql)
    await tx.query('INSERT INTO c11_migrations (filename,checksum) VALUES ($1,$2)', [routeFile, hashSecret(sql)])
    await tx.query('INSERT INTO route_confirmations (org_id,order_id,version_id,author_id) VALUES ($1,$2,$3,$4)',
      [org, order, version, actor])
    await tx.query(`
      INSERT INTO operations (org_id,order_id,order_version_id,id,workshop_id,stage)
      VALUES ($1,$2,$3,$4,$5,'Стадия'),($1,$2,$3,$6,$5,'Стадия бригады')`,
    [org, order, version, plannedOperation, workshop, crewOperation])
  })
  const issueFile = '010_operation_issues.sql'
  await transaction(owner, async tx => {
    const sql = await readFile(new URL(issueFile, dir), 'utf8')
    await tx.query(sql)
    await tx.query('INSERT INTO c11_migrations (filename,checksum) VALUES ($1,$2)', [issueFile, hashSecret(sql)])
    await tx.query(`
      INSERT INTO operation_issues (org_id,order_id,order_version_id,operation_id,author_id)
      VALUES ($1,$2,$3,$4,$5),($1,$2,$3,$6,$5)`,
    [org, order, version, plannedOperation, actor, crewOperation])
  })
  await transaction(owner, async tx => {
    for (const filename of ['011_operation_assignments.sql', '012_workshop_queue_reorders.sql',
      '013_operation_assignment_revisions.sql', '014_operation_crew_assignments.sql']) {
      const sql = await readFile(new URL(filename, dir), 'utf8')
      await tx.query(sql)
      await tx.query('INSERT INTO c11_migrations (filename,checksum) VALUES ($1,$2)', [filename, hashSecret(sql)])
    }
    const members = [randomUUID(), randomUUID()].sort()
    for (const [index, operator] of members.entries()) {
      await tx.query(`
        INSERT INTO employees (org_id,id,login,name,role,password_hash,must_change_password)
        SELECT org_id,$2,$4,'Оператор миграции','operator',password_hash,false
        FROM employees WHERE (org_id,id)=($1,$3)`, [org, operator, actor, 'migration-operator-' + index])
      await tx.query('INSERT INTO employee_workshops (org_id,employee_id,workshop_id) VALUES ($1,$2,$3)', [org, operator, workshop])
    }
    await tx.query(`
      INSERT INTO operation_assignments (org_id,order_id,order_version_id,operation_id,employee_id,author_id,reason)
      VALUES ($1,$2,$3,$4,$5,$6,'Проверка сохранности назначения')`, [org, order, version, plannedOperation, members[0], actor])
    await tx.query(`
      INSERT INTO operation_assignments (org_id,order_id,order_version_id,operation_id,author_id,reason,crew_employee_ids)
      VALUES ($1,$2,$3,$4,$5,'Проверка сохранности состава',$6)`, [org, order, version, crewOperation, actor, members])
  })
  const oldAssignments = (await owner.query('SELECT * FROM operation_assignments ORDER BY operation_id')).rows
  const before = await owner.query('SELECT filename,checksum,applied_at FROM c11_migrations ORDER BY filename')
  const beforeQuality = await owner.query('SELECT * FROM incoming_quality_cases ORDER BY id')
  assert.equal(before.rows.length, 14)
  await owner.query(`CREATE FUNCTION fail_review_upgrade() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic upgrade rollback'; END $$;
    CREATE TRIGGER reject_review BEFORE INSERT ON c11_migrations FOR EACH ROW
      WHEN (NEW.filename='034_conflict_reviewed.sql') EXECUTE FUNCTION fail_review_upgrade()`)
  await assert.rejects(migrate(owner, 'test', role), /synthetic upgrade rollback/)
  assert.deepEqual((await owner.query('SELECT * FROM c11_migrations ORDER BY filename')).rows, before.rows)
  assert.deepEqual((await owner.query('SELECT * FROM operation_assignments ORDER BY operation_id')).rows, oldAssignments)
  await owner.query('DROP TRIGGER reject_review ON c11_migrations; DROP FUNCTION fail_review_upgrade()')
  const previous = (await readdir(dir)).filter(name => /^0(1[5-9]|2[0-9]|3[0-4])_/.test(name)).sort()
  await transaction(owner, async tx => {
    for (const filename of previous) {
      const sql = await readFile(new URL(filename, dir), 'utf8')
      await tx.query(sql)
      await tx.query('INSERT INTO c11_migrations (filename,checksum) VALUES ($1,$2)', [filename, hashSecret(sql)])
    }
  })
  const populated = (await owner.query('SELECT * FROM c11_migrations ORDER BY filename')).rows
  assert.equal(populated.length, 34)
  await owner.query(`CREATE FUNCTION fail_adjust_upgrade() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic adjustment rollback'; END $$;
    CREATE TRIGGER reject_adjust BEFORE INSERT ON c11_migrations FOR EACH ROW
      WHEN (NEW.filename='035_accounting_adjusted.sql') EXECUTE FUNCTION fail_adjust_upgrade()`)
  await assert.rejects(migrate(owner, 'test', role), /synthetic adjustment rollback/)
  assert.deepEqual((await owner.query('SELECT * FROM c11_migrations ORDER BY filename')).rows, populated)
  await assert.rejects(owner.query('SELECT late_event_id FROM stock_movements'), { code: '42703' })
  await owner.query('DROP TRIGGER reject_adjust ON c11_migrations; DROP FUNCTION fail_adjust_upgrade()')
  const filename = '035_accounting_adjusted.sql'
  const sql = await readFile(new URL(filename, dir), 'utf8')
  await transaction(owner, async tx => {
    await tx.query(sql)
    await tx.query('INSERT INTO c11_migrations (filename,checksum) VALUES ($1,$2)', [filename, hashSecret(sql)])
  })
  const view = "SELECT pg_get_viewdef('transferable_quality_holds'::regclass)"
  const previousView = (await owner.query(view)).rows
  await owner.query(`CREATE FUNCTION fail_release_upgrade() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic release rollback'; END $$;
    CREATE TRIGGER reject_release BEFORE INSERT ON c11_migrations FOR EACH ROW
      WHEN (NEW.filename='036_reserve_released.sql') EXECUTE FUNCTION fail_release_upgrade()`)
  await assert.rejects(migrate(owner, 'test', role), /synthetic release rollback/)
  assert.deepEqual((await owner.query(view)).rows, previousView)
  assert.equal((await owner.query('SELECT FROM c11_migrations')).rowCount, 35)
  await owner.query('DROP TRIGGER reject_release ON c11_migrations; DROP FUNCTION fail_release_upgrade()')
  const release = '036_reserve_released.sql'
  const releaseSql = await readFile(new URL(release, dir), 'utf8')
  await transaction(owner, async tx => {
    await tx.query(releaseSql)
    await tx.query('INSERT INTO c11_migrations (filename,checksum) VALUES ($1,$2)', [release, hashSecret(releaseSql)])
  })
  await owner.query(`CREATE FUNCTION fail_damage_upgrade() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic damage rollback'; END $$;
    CREATE TRIGGER reject_damage BEFORE INSERT ON c11_migrations FOR EACH ROW
      WHEN (NEW.filename='037_damage.sql') EXECUTE FUNCTION fail_damage_upgrade()`)
  await assert.rejects(migrate(owner, 'test', role), /synthetic damage rollback/)
  assert.equal((await owner.query('SELECT FROM c11_migrations')).rowCount, 36)
  await assert.rejects(owner.query('SELECT FROM received_damage'), { code: '42P01' })
  await owner.query('DROP TRIGGER reject_damage ON c11_migrations; DROP FUNCTION fail_damage_upgrade()')
  const damage = '037_damage.sql'
  const damageSql = await readFile(new URL(damage, dir), 'utf8')
  await transaction(owner, async tx => {
    await tx.query(damageSql)
    await tx.query('INSERT INTO c11_migrations (filename,checksum) VALUES ($1,$2)', [damage, hashSecret(damageSql)])
  })
  await owner.query(`CREATE FUNCTION fail_ack_upgrade() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic ACK rollback'; END $$;
    CREATE TRIGGER reject_ack BEFORE INSERT ON c11_migrations FOR EACH ROW
      WHEN (NEW.filename='038_version_ack.sql') EXECUTE FUNCTION fail_ack_upgrade()`)
  await assert.rejects(migrate(owner, 'test', role), /synthetic ACK rollback/)
  assert.equal((await owner.query('SELECT FROM c11_migrations')).rowCount, 37)
  await assert.rejects(owner.query('SELECT FROM operation_version_acknowledgements'), { code: '42P01' })
  await owner.query('DROP TRIGGER reject_ack ON c11_migrations; DROP FUNCTION fail_ack_upgrade()')
  await migrate(owner, 'test', role)
  const after = await owner.query('SELECT filename,checksum,applied_at FROM c11_migrations ORDER BY filename')
  await migrate(owner, 'test', role)
  assert.equal(after.rows.length, 45)
  assert.equal(after.rows[24].filename, '025_mixing_submitted.sql')
  assert.equal(after.rows[25].filename, '026_component_preparation.sql')
  assert.equal(after.rows[26].filename, '027_preparation_mode.sql')
  assert.equal(after.rows[27].filename, '028_mixing_resubmission.sql')
  assert.equal(after.rows[28].filename, '029_mixing_close.sql')
  assert.equal(after.rows[29].filename, '030_production_quality.sql')
  assert.equal(after.rows[30].filename, '031_opening_inventory.sql')
  assert.equal(after.rows[31].filename, '032_opening_quality.sql')
  assert.equal(after.rows[32].filename, '033_reserve_reconciled.sql')
  assert.equal(after.rows[33].filename, '034_conflict_reviewed.sql')
  assert.equal(after.rows[34].filename, '035_accounting_adjusted.sql')
  assert.equal(after.rows[35].filename, '036_reserve_released.sql')
  assert.equal(after.rows[37].filename, '038_version_ack.sql')
  assert.equal(after.rows[38].filename, '039_late_submission.sql')
  assert.equal(after.rows[39].filename, '040_submission_resolutions.sql')
  assert.equal(after.rows[41].filename, '042_mix_application.sql')
  assert.equal(after.rows[43].filename, '044_production_recheck.sql')
  assert.equal(after.rows[44].filename, '045_closed_density.sql')
  assert.equal(after.rows[42].filename, "043_mix_errors.sql")
  assert.equal((await runtime.query('SELECT FROM operation_version_applications')).rowCount, 0)
  await assert.rejects(runtime.query('DELETE FROM operation_version_applications'), { code: '42501' })
  assert.equal(after.rows[40].filename, '041_mix_applicability.sql')
  await assert.rejects(runtime.query('DELETE FROM submission_resolutions'), { code: '42501' })
  assert.equal((await runtime.query('SELECT FROM operation_version_acknowledgements')).rowCount, 0)
  await assert.rejects(runtime.query('DELETE FROM operation_version_acknowledgements'), { code: '42501' })
  assert.equal(after.rows[36].filename, "037_damage.sql")
  assert.equal((await runtime.query('SELECT * FROM opening_rows')).rowCount, 0)
  assert.deepEqual(after.rows.slice(0, 14), before.rows)
  assert.deepEqual((await owner.query('SELECT filename,checksum,applied_at FROM c11_migrations ORDER BY filename')).rows, after.rows)
  assert.deepEqual((await runtime.query('SELECT * FROM incoming_quality_cases ORDER BY id')).rows, beforeQuality.rows)
  assert.deepEqual((await runtime.query('SELECT id,workshop_id,code FROM locations')).rows,
    [{ id: location, workshop_id: workshop, code: 'Shelf' }])
  assert.equal((await owner.query('SELECT 1 FROM workshop_rooms')).rowCount, 0)
  assert.equal((await runtime.query('SELECT 1 FROM material_requests')).rowCount, 0)
  assert.equal((await runtime.query('SELECT 1 FROM transfers')).rowCount, 0)
  await assert.rejects(runtime.query('DELETE FROM transfers'), { code: '42501' })
  await assert.rejects(runtime.query("UPDATE material_requests SET materials='[]'"), { code: '42501' })
  await assert.rejects(runtime.query('SELECT 1 FROM workshop_rooms'), { code: '42501' })
  assert.deepEqual((await runtime.query('SELECT id,status,current_version_id,approved_version_id FROM production_orders')).rows,
    [{ id: order, status: 'approved', current_version_id: version, approved_version_id: version }])
  assert.deepEqual((await runtime.query('SELECT snapshot FROM production_order_versions')).rows, [{ snapshot }])
  assert.deepEqual((await runtime.query('SELECT version_id,action,author_id FROM order_decisions')).rows,
    [{ version_id: version, action: 'force_approve', author_id: actor }])
  assert.deepEqual((await runtime.query('SELECT version_id FROM route_confirmations')).rows, [{ version_id: version }])
  const operationIds = [plannedOperation, crewOperation].sort()
  assert.deepEqual((await runtime.query('SELECT id,workshop_id FROM operations ORDER BY id')).rows,
    operationIds.map(id => ({ id, workshop_id: workshop })))
  assert.deepEqual((await runtime.query('SELECT operation_id FROM operation_issues ORDER BY operation_id')).rows,
    operationIds.map(id => ({ operation_id: id })))
  assert.deepEqual((await runtime.query('SELECT * FROM operation_assignments ORDER BY operation_id')).rows, oldAssignments)
  assert.deepEqual((await runtime.query('SELECT * FROM current_operation_assignments ORDER BY operation_id')).rows, oldAssignments)
  await assert.rejects(runtime.query('UPDATE operation_assignments SET revision=2'), { code: '42501' })
  assert.equal((await runtime.query('SELECT 1 FROM workshop_queue_reorders')).rowCount, 0)
  await assert.rejects(runtime.query('UPDATE workshop_queue_reorders SET revision=1'), { code: '42501' })
  assert.deepEqual((await runtime.query('SELECT original,original_hash FROM server_events WHERE event_id=$1', [draftEvent])).rows,
    [{ original: draftOriginal, original_hash: hashSecret(draftOriginal) }])
  assert.deepEqual((await runtime.query('SELECT id,revision,spec FROM production_order_drafts')).rows,
    [{ id: initialDraft, revision: 1, spec: draftSpec }])
  assert.equal((await runtime.query('SELECT id FROM app_installation')).rows[0].id, installation)

  for (const expected of figures) {
    assert.deepEqual((await runtime.query('SELECT original,original_hash FROM server_events WHERE event_id=$1', [expected.event])).rows[0],
      { original: expected.original, original_hash: expected.checksum })
    assert.deepEqual((await runtime.query(`SELECT physical_quantity::text, input_check_required FROM stock_positions
      JOIN lots ON (lots.org_id,lots.id)=(stock_positions.org_id,stock_positions.lot_id) WHERE stock_positions.id=$1`, [expected.position])).rows[0],
    { physical_quantity: '5', input_check_required: expected.required })
    assert.deepEqual((await runtime.query('SELECT reason FROM active_quality_holds WHERE position_id=$1', [expected.position])).rows,
      expected.required ? [{ reason: 'incoming_legacy_review' }] : [])
  }
  assert.equal((await runtime.query('SELECT count(*)::int AS count FROM stock_movements')).rows[0].count, 2)
  assert.deepEqual((await runtime.query('SELECT id,kind,version_id FROM incoming_quality_cases')).rows,
    [{ id: figures[0].action, kind: 'legacy', version_id: null }])
  await assert.rejects(runtime.query('UPDATE lots SET input_check_required=false'), { code: '42501' })
  for (const sql of ['UPDATE reservations SET quantity=1', 'DELETE FROM reservations',
    'UPDATE stock_movements SET quantity=-1', 'DELETE FROM stock_movements', 'DELETE FROM physical_actions',
    "UPDATE server_events SET original='changed'"]) {
    await assert.rejects(runtime.query(sql), { code: '42501' })
  }
  await assert.rejects(runtime.query('DELETE FROM server_events'), { code: '42501' })
  await assert.rejects(runtime.query("UPDATE measurements SET original_value='0'"), { code: '42501' })
  await assert.rejects(runtime.query("DELETE FROM measurements"), { code: '42501' })
  await assert.rejects(runtime.query('ALTER TABLE incoming_quality_cases ADD COLUMN unsafe text'), { code: '42501' })
})
