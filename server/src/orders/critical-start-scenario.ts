import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { LightMyRequestResponse } from 'fastify'
import type { Pool } from 'pg'
import { hashSecret, transaction } from '../db.js'

type Headers = Record<string, string>
type Response = Pick<LightMyRequestResponse, 'statusCode' | 'body' | 'json'>
type Request = (method: 'GET' | 'POST', path: string, headers?: Headers, body?: object) => Promise<Response>

function expect(response: Response, status: number, code?: string) {
  assert.equal(response.statusCode, status, response.body)
  const result = response.body ? response.json() : undefined
  if (code) assert.equal(result.code, code)
  return result
}

export async function verifyCriticalStart({
  owner, org, workshop, author, receiver, operator, otherOperator, chief, request,
}: {
  owner: Pool; org: string; workshop: string; author: string; receiver: string;
  operator: Headers; otherOperator: Headers; chief: Headers; request: Request;
}) {
  const fixture = await transaction(owner, async tx => {
    const [item, lot, unit, position, location, inbound, action] = Array.from({ length: 7 }, randomUUID)
    await tx.query(`INSERT INTO items (id,org_id,sku,name,kind,unit,created_by)
      VALUES ($1,$2,'T03-RAW','Учебное сырьё T03','raw','kg',$3)`, [item, org, author])
    await tx.query("INSERT INTO locations (id,org_id,workshop_id,code) VALUES ($1,$2,$3,'Учебная полка T03')", [location, org, workshop])
    const original = JSON.stringify({ type: 'inventory_inbound', eventId: inbound })
    await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,kind,original,original_hash,scope_revision)
      VALUES ($1,$2,$3,'inventory_inbound',$4,$5,0)`, [org, inbound, author, original, hashSecret(original)])
    await tx.query(`INSERT INTO lots (org_id,id,item_id,number,manufacturer,input_check_required,created_event_id)
      VALUES ($1,$2,$3,'T03','Test',false,$4)`, [org, lot, item, inbound])
    await tx.query("INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,'T03-10','package')", [org, unit, lot])
    await tx.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
      VALUES ($1,$2,$3,$4,$5,10)`, [org, position, lot, unit, location])
    await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)',
      [org, action, inbound, hashSecret(original)])
    await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,supplier,arrived_at)
      VALUES ($1,$2,$3,$4,'inventory_inbound',10,'Test',clock_timestamp())`, [org, randomUUID(), position, action])
    const operations = []
    const stage = 'Учебный критический замес'
    const plan = { requirements: {
      operations: [{ stage, critical: true, requirements: 'Учебная рецептура' }],
      materials: [{ itemId: item, quantityPerBatch: '1' }], stageDependencies: [], recipeBasis: { mass: '1', unit: 'kg' },
    }, route: { mixing: true, mixingStage: stage, batches: [{ count: 1, mass: '8', unit: 'kg' }] } }
    for (let index = 0; index < 2; index++) {
      const [draft, event, order, version, operation] = Array.from({ length: 5 }, randomUUID)
      const spec = { title: 'Учебный T03', description: '' }
      const draftOriginal = JSON.stringify({ eventId: event, type: 'draft_saved', payload: { draftId: draft, spec } })
      await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,draft_id,original,original_hash,scope_revision)
        VALUES ($1,$2,$3,$4,$5,$6,0)`, [org, event, author, draft, draftOriginal, hashSecret(draftOriginal)])
      await tx.query(`INSERT INTO production_order_drafts (org_id,id,owner_id,revision,spec,updated_at,event_id)
        VALUES ($1,$2,$3,1,$4,clock_timestamp(),$5)`, [org, draft, author, spec, event])
      await tx.query(`INSERT INTO server_changes (org_id,owner_id,sequence,draft_id,draft_revision,data)
        SELECT $1,$2,COALESCE(max(sequence),0)+1,$3,1,$4 FROM server_changes WHERE (org_id,owner_id)=($1,$2)`,
      [org, author, draft, spec])
      await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [event])
      await tx.query(`INSERT INTO production_orders (org_id,id,number,draft_id,draft_revision,created_by,source,status)
        SELECT $1,$2,COALESCE(max(number),0)+1,$3,1,$4,'experimental','submitted' FROM production_orders WHERE org_id=$1`,
      [org, order, draft, author])
      await tx.query(`INSERT INTO production_order_versions (org_id,order_id,id,version,proposal,author_id,reason,snapshot)
        VALUES ($1,$2,$3,1,false,$4,'Учебная версия',$5)`, [org, order, version, author, { ...spec, plan, proposedItems: [] }])
      await tx.query("UPDATE production_orders SET status='approved',current_version_id=$2,approved_version_id=$2 WHERE id=$1", [order, version])
      await tx.query(`INSERT INTO order_decisions (org_id,order_id,version_id,action,reason,author_id)
        VALUES ($1,$2,$3,'force_approve','Учебное решение',$4)`, [org, order, version, author])
      await tx.query('INSERT INTO route_confirmations (org_id,order_id,version_id,author_id) VALUES ($1,$2,$3,$4)', [org, order, version, author])
      await tx.query('INSERT INTO operations (org_id,order_id,order_version_id,id,workshop_id,stage) VALUES ($1,$2,$3,$4,$5,$6)',
        [org, order, version, operation, workshop, stage])
      await tx.query('INSERT INTO operation_issues (org_id,order_id,order_version_id,operation_id,author_id) VALUES ($1,$2,$3,$4,$5)',
        [org, order, version, operation, author])
      await tx.query(`INSERT INTO operation_assignments (org_id,order_id,order_version_id,operation_id,employee_id,author_id,reason,revision)
        VALUES ($1,$2,$3,$4,$5,$6,'Назначение T03',1)`, [org, order, version, operation, receiver, author])
      operations.push({ operation, version })
    }
    return { location, position, operations }
  })
  const [first, second] = fixture.operations
  const send = (target: typeof first, key = randomUUID(), existingAuthorizationId?: string, access = operator,
    versionId = target.version, requestedQuantity = '8',
  ) => request('POST', '/operations/' + target.operation + '/critical-start',
    { ...access, 'idempotency-key': key }, { versionId, requestedQuantity, unit: 'kg', existingAuthorizationId })
  const totals = async () => (await owner.query(`
    SELECT (SELECT count(*)::int FROM start_authorizations WHERE org_id=$1) AS authorizations,
      (SELECT count(*)::int FROM reservations WHERE (org_id,position_id)=($1,$2)) AS reserves,
      (SELECT coalesce(sum(remaining),0)::text FROM reservations WHERE (org_id,position_id)=($1,$2)) AS reserved,
      (SELECT count(*)::int FROM stock_movements WHERE (org_id,position_id)=($1,$2)) AS movements,
      (SELECT physical_quantity::text FROM stock_positions WHERE (org_id,id)=($1,$2)) AS physical`,
  [org, fixture.position])).rows[0]
  assert.deepEqual(await totals(), { authorizations: 0, reserves: 0, reserved: '0', movements: 1, physical: '10' })
  expect(await send(first, randomUUID(), undefined, chief), 403, 'permission_denied')
  expect(await send(first, randomUUID(), undefined, otherOperator), 403, 'permission_denied')
  expect(await send(first, randomUUID(), undefined, operator, randomUUID()), 409, 'version_stale')
  expect(await send(first, randomUUID(), undefined, operator, first.version, '7'), 409, 'quantity_exceeds_authorization')
  const keys = [randomUUID(), randomUUID()]
  const results = await Promise.all([send(first, keys[0]), send(second, keys[1])])
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409], results.map(r => r.body).join('\n'))
  const winningIndex = results.findIndex(r => r.statusCode === 200)
  const winner = fixture.operations[winningIndex]
  const key = keys[winningIndex]
  const receipt = expect(results[winningIndex], 200)
  expect(results[1-winningIndex], 409, 'insufficient_quantity')
  assert.equal(receipt.replayed, false)
  assert.equal(receipt.authorizedQuantity, '8')
  assert.equal(receipt.reservationIds.length, 1)
  const unchanged = { authorizations: 1, reserves: 1, reserved: '8', movements: 1, physical: '10' }
  assert.deepEqual(await totals(), unchanged)
  const visible = expect(await request('GET', '/inventory?locationId=' + fixture.location, chief), 200)[0]
  assert.equal(visible.availableQuantity, '2')
  assert.equal(visible.physicalQuantity, '10')

  const authorization = receipt.startAuthorizationId
  assert.deepEqual(expect(await send(winner, key), 200), { ...receipt, replayed: true })
  expect(await send(winner, key, authorization), 409, 'idempotency_mismatch')
  expect(await send(winner), 409, 'version_stale')
  const freshKey = randomUUID()
  const fresh = expect(await send(winner, freshKey, authorization), 200)
  assert.deepEqual(fresh, { ...receipt, authorizedAt: fresh.authorizedAt })
  assert.ok(Date.parse(fresh.authorizedAt) >= Date.parse(receipt.authorizedAt))
  assert.deepEqual(expect(await send(winner, freshKey, authorization), 200), { ...fresh, replayed: true })
  assert.deepEqual(await totals(), unchanged)

  const hold = randomUUID()
  await owner.query("INSERT INTO quality_holds (org_id,id,position_id,reason) VALUES ($1,$2,$3,'isolation')", [org, hold, fixture.position])
  expect(await send(winner, randomUUID(), authorization), 409, 'quality_restricted')
  assert.deepEqual(expect(await send(winner, key), 200), { ...receipt, replayed: true })
  assert.deepEqual(await totals(), unchanged)
  await owner.query('DELETE FROM quality_holds WHERE id=$1', [hold])

  // The producer of the used marker belongs to the later execution slice.
  await owner.query('UPDATE start_authorizations SET used_at=clock_timestamp() WHERE id=$1', [authorization])
  expect(await send(winner, randomUUID(), authorization), 409, 'version_stale')
  expect(await send(winner), 409, 'version_stale')
  assert.deepEqual(await totals(), unchanged)
  console.log('T03: one reserve 8/10 kg, available 2 kg; replay historical, revalidation reuses reserve; quality change and used marker block restart.')
}
