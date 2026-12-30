import { randomUUID } from 'node:crypto'
import { connect, hashPassword, hashSecret, required, transaction } from '../../server/dist/db.js'

if (required('APP_ENV') !== 'test' || !/^https:\/\/10\.0\.2\.2:\d+$/.test(required('WEB_ORIGIN'))) {
  throw new Error('The queue fixture requires the isolated Android emulator server')
}
const preparation = process.argv[2] === '--preparation'
const crew = preparation && process.argv[3] === 'preparationConflict'
const split = preparation && process.argv[3] === 'preparationPackages'
const twoItems = !preparation || crew
const db = connect(required('MIGRATION_DATABASE_URL'))
try {
  const password = randomUUID()
  const passwordHash = await hashPassword(password)
  const [org, chief, first, second, source, empty, order, version, operation, event, draft, supervisor] =
    Array.from({ length: 12 }, randomUUID)
  const [item, location, lot, unit, adjacentUnit] = Array.from({ length: 5 }, randomUUID)
  const [itemB, lotB] = [randomUUID(), randomUUID()]
  const [position, adjacent] = [randomUUID(), randomUUID()].sort()
  const stage = 'Учебная выданная операция'
  let initialCard, opening
  const [warehouse, keeper, shelf] = Array.from({ length: 3 }, randomUUID)
  const route = process.argv[2] === '--opening'
  const cases = [
    { order, version, operation, event, draft, stage, priority: 'normal', critical: false },
    ...['normal', 'high'].map(priority => {
      const [order, version, operation, event, draft] = Array.from({ length: 5 }, randomUUID)
      return { order, version, operation, event, draft, stage: 'Учебная стадия ' + priority, priority, critical: priority === 'high' }
    }),
  ]
  await transaction(db, async tx => {
    await tx.query("INSERT INTO organizations (id,name) VALUES ($1,'Android queue Test')", [org])
    await tx.query(`INSERT INTO employees (org_id,id,name,login,role,password_hash,must_change_password)
      VALUES ($1,$2,'Учебный начальник','queue-chief','chief',$5,false),
             ($1,$3,'Учебный оператор А','queue-a','operator',$5,false),
             ($1,$4,'Учебный оператор Б','queue-b','operator',$5,false)`, [org, chief, first, second, passwordHash])
    await tx.query(`INSERT INTO employees (org_id,id,name,login,role,password_hash,must_change_password)
      VALUES ($1,$2,'Учебный мастер','queue-master','supervisor',$3,false)`, [org, supervisor, passwordHash])
    await tx.query("INSERT INTO workshops (org_id,id,code) VALUES ($1,$2,'А · Выдано'),($1,$3,'Б · Пусто')", [org, source, empty])
    await tx.query('INSERT INTO employee_workshops (org_id,employee_id,workshop_id) VALUES ($1,$2,$4),($1,$2,$5),($1,$3,$4),($1,$6,$4)',
      [org, first, second, source, empty, supervisor])
    if (!preparation) {
      const qa = randomUUID()
      await tx.query(`INSERT INTO employees (org_id,id,name,login,role,password_hash,must_change_password)
        VALUES ($1,$2,'Учебный ОТК','queue-qa','qa',$3,false)`, [org, qa, passwordHash])
      await tx.query('INSERT INTO employee_workshops (org_id,employee_id,workshop_id) VALUES ($1,$2,$3)', [org, qa, source])
      await tx.query(`INSERT INTO employees (org_id,id,name,login,role,password_hash,must_change_password)
        VALUES ($1,$2,'Учебный технолог','queue-tech','technologist',$3,false)`, [org, randomUUID(), passwordHash])
      await tx.query(`INSERT INTO items (org_id,id,sku,name,kind,unit,created_by)
        SELECT $1,gen_random_uuid(),'R'||i,'Сырьё '||i,'raw','г',$2 FROM generate_series(0,8) i`, [org, chief])
      await tx.query(`INSERT INTO items (org_id,id,sku,name,kind,unit,created_by)
        VALUES ($1,$2,'F','Изделие','finished','шт',$3),($1,gen_random_uuid(),'S','Проба','intermediate','kg',$3),
               ($1,gen_random_uuid(),'S2','Проба','intermediate','kg',$3)`, [org, randomUUID(), chief])
      await tx.query(`INSERT INTO employees (org_id,id,name,login,role,password_hash,must_change_password)
        VALUES ($1,$2,'Учебный кладовщик','queue-store','warehouse',$3,false)`, [org, keeper, passwordHash])
      await tx.query("INSERT INTO workshops (org_id,id,code) VALUES ($1,$2,'Склад')", [org, warehouse])
      await tx.query("INSERT INTO locations (org_id,id,workshop_id,code) VALUES ($1,$2,$3,'Полка отправки')", [org, shelf, warehouse])
      await tx.query('INSERT INTO employee_workshops (org_id,employee_id,workshop_id) VALUES ($1,$2,$3)', [org, keeper, warehouse])
      if (route) {
        const inspector = randomUUID()
        await tx.query(`INSERT INTO employees (org_id,id,name,login,role,password_hash,must_change_password)
          VALUES ($1,$2,'ОТК склада','queue-inspector','qa',$3,false)`, [org, inspector, passwordHash])
        await tx.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [org, inspector, warehouse])
      }
    }
    await tx.query(`INSERT INTO items (org_id,id,sku,name,kind,unit,created_by)
      VALUES ($1,$2,'android-mix','Учебное сырьё','raw','kg',$3)`, [org, item, chief])
    if (twoItems) {
      await tx.query(`INSERT INTO items (org_id,id,sku,name,kind,unit,created_by)
        VALUES ($1,$2,'android-mix-b','Учебное сырьё Б','raw','kg',$3)`, [org, itemB, chief])
    }
  })
  // Opening closes on the first order or lot. Install unrelated queue cases only after the UI cutover.
  if (route) {
    const { openStock } = await import('./opening-web.route.mjs')
    opening = await openStock({ origin: required('WEB_ORIGIN'), organizationId: org, password }, shelf, item, itemB)
  }
  await transaction(db, async tx => {
    for (const [index, entry] of cases.entries()) {
      const { order, version, operation, event, draft, stage, priority, critical } = entry
      const plan = { priority, requirements: { operations: [{ stage, ...(critical && { critical: true }) }], stageDependencies: [] } }
      if (critical && !preparation) {
        const { rows: [output] } = await tx.query("SELECT id FROM items WHERE org_id=$1 AND sku='S'", [org])
        const { rows: [product] } = await tx.query("SELECT id FROM items WHERE org_id=$1 AND sku='F'", [org])
        initialCard = {
          applicability: { product: 'Изделие', resultKind: 'finished', format: 'Образец', itemId: product.id },
          operations: [{ stage, critical, requirements: 'Учебный замес' }], stageDependencies: [],
          recipeBasis: { mass: '1', unit: 'kg' },
          materials: [
            { itemId: item, quantityPerBatch: '0.4', preparationRequired: false },
            { itemId: itemB, quantityPerBatch: '0.6', preparationRequired: false },
          ],
          criteria: [{ field: 'Вязкость', mixingIndicator: 'viscosity', unit: 'Па·с',
            method: 'QC-17', comparison: 'max', value: '1.3000' }],
          mixOutputs: [{ mixType: 'А', itemId: output.id, qcRequired: true }],
          targets: [
            { field: 'Вязкость', mixingIndicator: 'viscosity', unit: 'Па·с', value: '1' },
            { field: 'Плотность', mixingIndicator: 'density', unit: 'г/см³', value: '1' },
            { field: 'Помол', mixingIndicator: 'grind_fineness', unit: 'мкм', value: '1' },
            { field: 'Сухой остаток', mixingIndicator: 'dry_solids_fraction', unit: '%', value: '1' },
          ],
        }
        continue
      }
      if (critical) {
        plan.route = { mixing: true, mixingStage: stage, batches: [{ mass: '18', unit: 'kg', count: 1 }] }
        plan.requirements.recipeBasis = { mass: '1', unit: 'kg' }
        plan.requirements.materials = (crew ? [item, itemB] : [item]).map(itemId => ({
          itemId, quantityPerBatch: crew ? '0.5' : '1', preparationRequired: true,
        }))
      }
      const spec = { title: 'Учебное ПЗ', description: '' }
      const original = JSON.stringify({ envelopeVersion: 1, eventId: event, type: 'draft_saved',
        authorId: chief, payload: { draftId: draft, baseRevision: 0, spec } })
      await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,draft_id,original,original_hash,scope_revision)
        VALUES ($1,$2,$3,$4,$5,$6,0)`, [org, event, chief, draft, original, hashSecret(original)])
      await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [event])
      await tx.query(`INSERT INTO production_order_drafts (org_id,id,owner_id,revision,spec,updated_at,event_id)
        VALUES ($1,$2,$3,1,$4,clock_timestamp(),$5)`, [org, draft, chief, spec, event])
      await tx.query('INSERT INTO server_changes VALUES ($1,$2,$5,$3,1,$4)', [org, chief, draft, spec, index + 1])
      await tx.query(`INSERT INTO production_orders (org_id,id,number,draft_id,draft_revision,created_by,source,status)
        VALUES ($1,$2,$5,$3,1,$4,'experimental','submitted')`, [org, order, draft, chief, index + 1])
      if (index === 0) {
        plan.route = { mixing: true, mixingStage: stage, batches: [{ mass: '5', unit: 'kg', count: 2 }] }
        plan.requirements.recipeBasis = { mass: '1', unit: 'kg' }
        // 10 kg planned: 8.4 - 0.4 = 8 kg missing for A, 1.6 - 1.6 = 0 for B.
        plan.requirements.materials = preparation ? [{ itemId: item, quantityPerBatch: '1' }] : [
          { itemId: item, quantityPerBatch: '0.84' }, { itemId: itemB, quantityPerBatch: '0.16' },
        ]
        await tx.query("INSERT INTO locations (org_id,id,workshop_id,code) VALUES ($1,$2,$3,'Android mix')",
          [org, location, source])
        await tx.query(`INSERT INTO lots (org_id,id,item_id,number,manufacturer,input_check_required,created_event_id)
          VALUES ($1,$2,$3,$5,'Test',false,$4)`, [org, lot, item, event, preparation ? 'Android mix' : 'Учебная партия'])
        if (preparation && twoItems) {
          await tx.query(`INSERT INTO lots (org_id,id,item_id,number,manufacturer,input_check_required,created_event_id)
            VALUES ($1,$2,$3,'Android mix B','Test',false,$4)`, [org, lotB, itemB, event])
        }
        if (preparation) {
          await tx.query("INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,'Android mix','package'),($1,$4,$5,'Android mix B','package')",
            [org, unit, lot, adjacentUnit, twoItems ? lotB : lot])
          await tx.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
            VALUES ($1,$2,$3,$4,$5,$6)`, [org, position, lot, unit, location, split ? '9' : '20'])
          if (twoItems || split) await tx.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
            VALUES ($1,$2,$3,$4,$5,$6)`, [org, adjacent, split ? lot : lotB, adjacentUnit, location, split ? '9' : '10'])
        }
      }
      await tx.query(`INSERT INTO production_order_versions (org_id,order_id,id,version,proposal,author_id,reason,snapshot)
        VALUES ($1,$2,$3,1,false,$4,'Учебная версия',$5)`, [org, order, version, chief,
        { ...spec, plan, proposedItems: [] }])
      await tx.query("UPDATE production_orders SET status='approved',current_version_id=$2,approved_version_id=$2 WHERE id=$1", [order, version])
      await tx.query(`INSERT INTO order_decisions (org_id,order_id,version_id,action,reason,author_id)
        VALUES ($1,$2,$3,'force_approve','Учебное решение',$4)`, [org, order, version, chief])
      await tx.query('INSERT INTO route_confirmations (org_id,order_id,version_id,author_id) VALUES ($1,$2,$3,$4)',
        [org, order, version, chief])
      await tx.query(`INSERT INTO operations (org_id,order_id,order_version_id,id,workshop_id,stage)
        VALUES ($1,$2,$3,$4,$5,$6)`, [org, order, version, operation, source, stage])
      await tx.query('INSERT INTO operation_issues (org_id,order_id,order_version_id,operation_id,author_id) VALUES ($1,$2,$3,$4,$5)',
        [org, order, version, operation, chief])
    }

    if (preparation) return
    const target = cases[1]
    await tx.query(`INSERT INTO material_requests (org_id,order_id,order_version_id,operation_id,author_id,at,materials)
      VALUES ($1,$2,$3,$4,$5,statement_timestamp(),$6)`,
    [org, target.order, target.version, target.operation, supervisor, JSON.stringify([{ itemId: item, quantity: '5', unit: 'kg' }])])
    for (const [code, quantity] of [['Учебная упаковка A', '2'], ['Учебная упаковка B', '3']]) {
      const [packageId, sourcePosition, transferId, dispatchEvent] = Array.from({ length: 4 }, randomUUID)
      const original = JSON.stringify({ type: 'warehouse_dispatch', eventId: dispatchEvent, physicalActionId: transferId })
      await tx.query("INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,$4,'package')", [org, packageId, lot, code])
      await tx.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
        VALUES ($1,$2,$3,$4,$5,0)`, [org, sourcePosition, lot, packageId, shelf])
      await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,kind,original,original_hash,scope_revision)
        VALUES ($1,$2,$3,'warehouse_dispatch',$4,$5,0)`, [org, dispatchEvent, chief, original, hashSecret(original)])
      await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [dispatchEvent])
      await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)',
        [org, transferId, dispatchEvent, hashSecret(original)])
      await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,dispatched_at)
        VALUES ($1,$2,$3,$4,'warehouse_dispatch',-$5::numeric,statement_timestamp())`,
      [org, randomUUID(), sourcePosition, transferId, quantity])
      await tx.query(`INSERT INTO transfers (org_id,id,operation_id,source_position_id,destination_workshop_id,sent_quantity,dispatched_at)
        VALUES ($1,$2,$3,$4,$5,$6,statement_timestamp())`, [org, transferId, target.operation, sourcePosition, source, quantity])
    }
  })
  process.stdout.write(JSON.stringify({ origin: required('WEB_ORIGIN'), organizationId: org, source, empty, first, second, operation, password, stage, supervisor, item, opening,
    ...(crew && { itemB }), ...(preparation ? { criticalOperation: cases[2].operation } : { initialCard }), criticalStage: cases[2].stage }))
} finally {
  await db.end()
}
