import { openInventory } from './opening-web.form.mjs'
import { openingRows } from './opening-web.route.mjs'
import assert from 'node:assert/strict'
import { canonicalJson, connect, hashSecret, required } from '../../server/dist/db.js'

async function receivePackages(page, origin, item, lot, packages) {
  await page.getByRole('button', { name: 'Оформить поступление' }).click()
  const form = page.locator('form').filter({ hasText: 'Номер партии производителя' })
  await form.locator('select:not([name])').selectOption({ label: item })
  await form.locator('[name=locationId]').selectOption({ label: 'Полка отправки' })
  await form.locator('[name=lotNumber]').fill(lot)
  await form.locator('[name=supplier]').fill('Test')
  if (packages.length === 2) await form.getByText('Добавить упаковку', { exact: true }).click()
  for (const [i, [code, quantity]] of packages.entries()) {
    const row = form.locator('fieldset').nth(i)
    await row.getByLabel('Код').fill(code)
    await row.getByLabel('Вид').fill('Пакет')
    await row.getByLabel('Количество').fill(quantity)
  }
  const inbound = page.waitForResponse(origin + '/api/v1/inventory/receipts')
  await form.getByText('Сохранить поступление', { exact: true }).click()
  const response = await inbound
  assert.equal(response.status(), 200)
  assert.equal((await response.json()).processingStatus, 'applied')
  await page.getByText('Поступление подтверждено сервером', { exact: true }).waitFor()
  return response.request().postDataJSON()
}

export async function checkDispatch(browser, fixture) {
  const { origin, organizationId: org, source, supervisor } = fixture
  const db = connect(required('DATABASE_URL'))
  try {
    const requests = await db.query(`SELECT p.id, p.number, r.operation_id, r.order_version_id FROM material_requests r
      JOIN production_orders p ON (p.org_id,p.id,p.approved_version_id)=(r.org_id,r.order_id,r.order_version_id)
      JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(p.org_id,p.id,p.current_version_id)
      WHERE r.org_id=$1 AND r.author_id=$2 AND p.status='approved' AND v.version=4`, [org, supervisor])
    assert.equal(requests.rowCount, 1)
    const target = requests.rows[0]
    const catalog = await db.query("SELECT id FROM items WHERE org_id=$1 AND sku='R3'", [org])
    assert.equal(catalog.rowCount, 1)
    const material = { item_id: catalog.rows[0].id, sku: 'R3', unit: 'г' }
    const page = await openInventory(browser, fixture)
    const inbound = await receivePackages(page, origin, 'R3 · Сырьё 3', 'R3-v4', [['R3-60', '60'], ['R3-50', '50']])
    assert.equal(inbound.itemId, material.item_id)
    const arrival = await db.query(`SELECT e.original::jsonb->'payload' AS payload
      FROM lots l JOIN server_events e ON (e.org_id,e.event_id)=(l.org_id,l.created_event_id)
      WHERE l.org_id=$1 AND l.id=$2 AND e.kind='inventory_inbound'`, [org, inbound.lotId])
    assert.equal(arrival.rowCount, 1)
    const { payload } = arrival.rows[0]
    assert.equal(payload.itemId, material.item_id)
    assert.equal(payload.lotId, inbound.lotId)
    assert.deepEqual(payload.packaging, ['60', '50'].map((quantity, i) => ({
      handlingUnitId: inbound.packaging[i].handlingUnitId, code: 'R3-' + quantity, kind: 'Пакет', quantity,
    })))

    const card = page.locator('details').filter({ hasText: 'ПЗ №' + target.number + ' · А · Выдано' })
    await card.locator('summary').click()
    const expected = [3, 4, 5, 6, 7, 8].map(i => 'Сырьё ' + i + ' · ' + (i < 6 ? 103 : 100) + ' г')
    assert.deepEqual((await card.locator(':scope > ul > li').allTextContents()).sort(), expected)
    await card.getByText('Подобрать упаковки', { exact: true }).click()
    await card.getByRole('checkbox', { name: /^R3-50 / }).waitFor()
    await card.getByRole('checkbox', { name: /^R3-60 / }).check()
    const dispatches = origin + '/api/v1/inventory/material-requests/' + target.operation_id + '/dispatches'
    const sent = page.waitForResponse(r => r.url() === dispatches && r.request().method() === 'POST')
    await card.getByText('Подтвердить отправку', { exact: true }).click()
    const response = await sent
    assert.equal(response.status(), 201)
    const receipt = await response.json()
    assert.equal(receipt.operationId, target.operation_id)
    assert.equal(receipt.destinationWorkshopId, source)
    assert.equal(receipt.transfers.length, 1)
    const [{ transferId }] = receipt.transfers
    assert.deepEqual(receipt.transfers, [{ transferId, handlingUnitId: inbound.packaging[0].handlingUnitId,
      packageCode: 'R3-60', lotId: inbound.lotId, quantity: '60', unit: 'г' }])
    await card.getByText('Отправлено на участок А · Выдано: R3-60.', { exact: true }).waitFor()

    const events = await db.query(`SELECT e.original::jsonb->'payload' AS payload, a.login
      FROM transfers t JOIN physical_actions f ON (f.org_id,f.action_id)=(t.org_id,t.id)
      JOIN server_events e ON (e.org_id,e.event_id)=(f.org_id,f.event_id)
      JOIN employees a ON (a.org_id,a.id)=(e.org_id,e.author_id)
      WHERE t.org_id=$1 AND t.operation_id=$2`, [org, target.operation_id])
    assert.deepEqual(events.rows, [{ login: 'queue-store', payload: {
      transferId, operationId: target.operation_id, orderId: target.id, versionId: target.order_version_id,
      sourcePositionId: inbound.positionId, destinationWorkshopId: source, lotId: inbound.lotId,
      handlingUnitId: inbound.packaging[0].handlingUnitId, quantity: '60', unit: 'г',
    } }])
    const stock = await db.query(`SELECT l.item_id, i.sku, i.unit, h.id, h.code, trim_scale(p.physical_quantity)::text AS remaining,
      t.id AS transfer, trim_scale(t.sent_quantity)::text AS sent, trim_scale(m.quantity)::text AS movement,
      m.kind, t.operation_id, t.destination_workshop_id
      FROM stock_positions p
      JOIN handling_units h ON (h.org_id,h.lot_id,h.id)=(p.org_id,p.lot_id,p.handling_unit_id)
      JOIN lots l ON (l.org_id,l.id)=(p.org_id,p.lot_id)
      JOIN items i ON (i.org_id,i.id)=(l.org_id,l.item_id)
      LEFT JOIN stock_movements m ON (m.org_id,m.position_id)=(p.org_id,p.id) AND m.kind<>'inventory_inbound'
      LEFT JOIN transfers t ON (t.org_id,t.id,t.source_position_id)=(m.org_id,m.action_id,m.position_id)
      WHERE p.org_id=$1 AND p.lot_id=$2
        AND NOT EXISTS (SELECT FROM reservations r WHERE r.org_id=p.org_id AND r.position_id=p.id)
        AND NOT EXISTS (SELECT FROM warehouse_transfer_receipts w WHERE w.org_id=t.org_id AND w.transfer_id=t.id)
      ORDER BY h.code`, [org, inbound.lotId])
    assert.deepEqual(stock.rows, [
      { ...material, id: inbound.packaging[1].handlingUnitId, code: 'R3-50',
        remaining: '50', transfer: null, sent: null, movement: null, kind: null,
        operation_id: null, destination_workshop_id: null },
      { ...material, id: inbound.packaging[0].handlingUnitId, code: 'R3-60',
        remaining: '0', transfer: transferId, sent: '60', movement: '-60', kind: 'warehouse_dispatch',
        operation_id: target.operation_id, destination_workshop_id: source },
    ])
    console.log('Chromium HTTPS: Android v4 request, six lines, R3 inbound and both package IDs verified, one whole 60 g package dispatched, 50 g untouched')
    return { transferId, orderId: target.id, number: target.number, versionId: target.order_version_id,
      operationId: target.operation_id, itemId: material.item_id,
      receipt, remainingPackageId: inbound.packaging[1].handlingUnitId }
  } finally {
    await db.end()
  }
}

export async function checkAfterReceipt(browser, fixture, dispatch) {
  const page = await openInventory(browser, fixture)
  const card = page.locator('details').filter({ hasText: 'ПЗ №' + dispatch.number + ' · А · Выдано' })
  const path = fixture.origin + '/api/v1/inventory/material-requests/' + dispatch.operationId
  const history = page.waitForResponse(path + '/dispatches')
  await card.locator('summary').click()
  const response = await history
  assert.equal(response.status(), 200)
  assert.deepEqual(await response.json(), { receipts: [dispatch.receipt] })
  await card.getByText('Отправлено на участок А · Выдано: R3-60.', { exact: true }).waitFor()

  // The accepted package belongs to the workshop. Only its whole sibling is still at the warehouse.
  const options = page.waitForResponse(path + '/package-options')
  await card.getByText('Подобрать упаковки', { exact: true }).click()
  const proposal = await options
  assert.equal(proposal.status(), 200)
  assert.deepEqual(await proposal.json(), { packages: [{
    itemId: dispatch.itemId, handlingUnitId: dispatch.remainingPackageId, packageCode: 'R3-50',
    lotNumber: 'R3-v4', locationCode: 'Полка отправки', quantity: '50', unit: 'г',
  }] })
  const choice = card.getByRole('checkbox', { name: 'R3-50 · партия R3-v4 · Полка отправки · 50 г', exact: true })
  await choice.waitFor()
  assert.equal(await card.getByRole('checkbox').count(), 1)
  assert.equal(await choice.isChecked(), false)
  console.log('Chromium HTTPS: original R3-60 receipt restored, only R3-50 offered and unselected')
}

export async function dispatchInputs(browser, fixture, loseReceipt, attempt) {
  const { origin, initialOrder: orderId, initialVersion: versionId, criticalOperation: operationId, source } = fixture
  const chief = await openInventory(browser, fixture, 'queue-chief')
  const request = JSON.parse(attempt.receipt)
  assert.equal(attempt.path, '/api/v1/production-orders/' + orderId + '/material-request')
  assert.deepEqual(JSON.parse(attempt.body), { baseVersionId: versionId })
  const context = { orderId, versionId, operationId, workshopId: source }
  const db = connect(required('DATABASE_URL'))
  try {
    const { rows } = await db.query(`SELECT r.at, r.materials, r.author_id, c.request_id, c.response, c.status_code
      FROM material_requests r
      JOIN command_idempotency c ON c.org_id=r.org_id AND c.actor_scope=r.author_id::text
        AND c.operation='material_request_create' AND c.response->>'operationId'=r.operation_id::text
      WHERE (r.org_id,r.order_id,r.order_version_id,r.operation_id)=($1,$2,$3,$4)`,
    [fixture.organizationId, orderId, versionId, operationId])
    assert.equal(rows.length, 1)
    const [row] = rows
    assert.deepEqual([row.request_id, row.status_code, row.response], [attempt.key, 201, request])
    assert.equal(row.author_id, fixture.supervisor)
    assert.deepEqual(request, { ...context, authorId: row.author_id, at: row.at.toISOString(), materials: row.materials })
    console.log('T15 Android master: lost 201 and exact replay, one request and audit', operationId, attempt.key)
  } finally { await db.end() }
  assert.equal(await chief.evaluate(async url => (await fetch(url)).status, attempt.path), 403)
  const path = '/api/v1/inventory/material-requests/' + operationId
  assert.equal(await chief.evaluate(async url => (await fetch(url)).status, path + '/package-options'), 403)
  const page = await openInventory(browser, fixture)
  const [a, b] = fixture.opening
  assert.deepEqual(request.materials, [
    { itemId: a.itemId, quantity: '0.4', unit: 'kg' }, { itemId: b.itemId, quantity: '0.6', unit: 'kg' },
  ])
  const card = page.locator('details').filter({ hasText: 'ПЗ №3 · А · Выдано' })
  const endpoint = origin + path + '/dispatches'
  const history = page.waitForResponse(endpoint)
  await card.locator('summary').click()
  assert.deepEqual(await (await history).json(), { receipts: [] })
  const options = page.waitForResponse(origin + path + '/package-options')
  await card.getByText('Подобрать упаковки', { exact: true }).click()
  const { packages } = await (await options).json()
  assert.equal(packages.length, 2)
  for (const { itemId, handlingUnitId, packageCode, quantity } of [a, b]) {
    assert.ok(packages.some(p => p.itemId === itemId && p.handlingUnitId === handlingUnitId && p.packageCode === packageCode))
    const name = packageCode + ' · партия ' + packageCode + ' · Полка отправки · ' + quantity + ' kg'
    await card.getByRole('checkbox', { name, exact: true }).check()
  }
  assert.equal(await card.getByRole('checkbox').count(), 2)
  const attempts = await loseReceipt(page, endpoint)
  const confirm = card.getByText('Подтвердить отправку', { exact: true })
  const sent = page.waitForResponse(endpoint)
  await confirm.click()
  const first = await sent
  assert.equal(first.status(), 201)
  const receipt = await first.json()
  assert.deepEqual([receipt.operationId, receipt.destinationWorkshopId, receipt.transfers.length], [operationId, source, 2])
  await card.getByText('Ответ об отправке не получен.', { exact: false }).waitFor()
  await card.getByText(/^Отправлено на участок А · Выдано/).waitFor()
  const inputs = [a, b].map(input => {
    const { packageCode: code, handlingUnitId, quantity } = input
    const transfer = receipt.transfers.find(t => t.handlingUnitId === handlingUnitId)
    assert.deepEqual(transfer, { transferId: transfer.transferId, handlingUnitId, packageCode: code,
      lotId: input.lotId, quantity, unit: 'kg' })
    return { ...transfer, positionId: input.positionId, itemId: input.itemId }
  })
  const before = await inputEvents(fixture, inputs)
  const retry = page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST')
  await confirm.click()
  const replay = await retry
  assert.equal(replay.status(), 201)
  assert.deepEqual(await replay.json(), receipt)
  assert.ok(attempts[0][0])
  assert.deepEqual(attempts, [attempts[0], attempts[0]])
  const refreshed = page.waitForResponse(origin + path + '/package-options')
  await card.getByText('Подобрать упаковки', { exact: true }).click()
  assert.deepEqual(await (await refreshed).json(), { packages: [] })
  await card.getByText('Доступных целых упаковок на складе нет.', { exact: true }).nth(1).waitFor()
  assert.equal(await card.getByRole('checkbox').count(), 0)
  assert.equal(await card.getByText('Подтвердить отправку', { exact: true }).count(), 0)
  assert.deepEqual(await inputEvents(fixture, inputs), before)
  return inputs
}

// Read the application's own movements, including their immutable sources, across retries.
export async function inputEvents(fixture, inputs, received = false) {
  const db = connect(required('DATABASE_URL'))
  try {
    assert.deepEqual(await openingRows(db, fixture), fixture.opening)
    const { rows } = await db.query(`SELECT h.id, p.id AS position, l.item_id, p.lot_id, m.id AS movement,
        m.kind, trim_scale(m.quantity)::text AS quantity, m.action_id, e.event_id, e.author_id, e.device_id,
        e.original, e.original_hash, e.dependency_id, a.login
      FROM handling_units h JOIN lots l ON (l.org_id,l.id)=(h.org_id,h.lot_id)
      JOIN stock_positions p ON (p.org_id,p.lot_id,p.handling_unit_id)=(h.org_id,l.id,h.id)
      JOIN stock_movements m ON (m.org_id,m.position_id)=(p.org_id,p.id)
      JOIN physical_actions f ON (f.org_id,f.action_id)=(m.org_id,m.action_id)
      JOIN server_events e ON (e.org_id,e.event_id,e.kind)=(f.org_id,f.event_id,m.kind)
      JOIN employees a ON (a.org_id,a.id)=(e.org_id,e.author_id)
      JOIN event_processing ep ON ep.event_id=e.event_id
      WHERE h.org_id=$1 AND h.id=ANY($2) AND ep.status='applied' AND m.kind<>'consumption'
      ORDER BY m.id`, [fixture.organizationId, inputs.map(i => i.handlingUnitId)])
    assert.equal(rows.length, received ? 6 : 4)
    for (const input of inputs) {
      const events = rows.filter(r => r.id === input.handlingUnitId)
      for (const row of events) {
        const original = JSON.parse(row.original)
        const mobile = row.kind === 'warehouse_transfer_receipt'
        assert.deepEqual([row.item_id, row.lot_id, original.type, original.authorId, original.eventId],
          [input.itemId, input.lotId, row.kind, row.author_id, row.event_id])
        assert.equal(row.login, mobile ? 'queue-a' : row.kind === 'opening_inventory' ? 'queue-chief' : 'queue-store')
        assert.equal(row.device_id, mobile ? original.deviceId : null)
        assert.deepEqual(row.original_hash, hashSecret(row.kind === 'warehouse_dispatch' ? row.original : canonicalJson(original)))
      }
      const arrival = events.find(r => r.kind === 'opening_inventory')
      const source = fixture.opening.find(r => r.handlingUnitId === input.handlingUnitId)
      assert.deepEqual([arrival.movement, arrival.event_id, JSON.parse(arrival.original).payload],
        [source.movementId, source.confirmationId, { stageId: source.stageId }])
      const sent = events.find(r => r.kind === 'warehouse_dispatch')
      assert.deepEqual([arrival.position, arrival.quantity, sent.position, sent.quantity, sent.action_id],
        [input.positionId, input.quantity, input.positionId, '-' + input.quantity, input.transferId])
      assert.deepEqual(JSON.parse(sent.original).payload, { transferId: input.transferId, operationId: fixture.criticalOperation,
        orderId: fixture.initialOrder, versionId: fixture.initialVersion, sourcePositionId: input.positionId,
        destinationWorkshopId: fixture.source, lotId: input.lotId, handlingUnitId: input.handlingUnitId,
        quantity: input.quantity, unit: 'kg' })
      if (received) {
        const credit = events.find(r => r.kind === 'warehouse_transfer_receipt')
        const event = JSON.parse(credit.original)
        assert.deepEqual([credit.dependency_id, event.dependencies, credit.quantity, credit.author_id, event.payload.transferId,
          event.payload.operationId], [sent.event_id, [sent.event_id], input.quantity, fixture.first, input.transferId, fixture.criticalOperation])
      }
    }
    const { rows: originals } = await db.query(`SELECT e.event_id, e.original, e.original_hash, e.author_id, a.login
      FROM server_events e JOIN employees a ON (a.org_id,a.id)=(e.org_id,e.author_id)
      JOIN event_processing ep ON ep.event_id=e.event_id AND ep.status='applied'
      WHERE e.org_id=$1 AND e.kind IN ('opening_staged','opening_quality_decided')
      ORDER BY e.event_id`, [fixture.organizationId])
    assert.equal(originals.length, 3)
    const act = originals.find(e => e.event_id === fixture.opening[0].stageId)
    assert.equal(act.login, 'queue-store')
    for (const e of originals) {
      const expected = e === act ? 'opening_staged' : 'opening_quality_decided'
      assert.deepEqual(e.original_hash, hashSecret(e.original))
      const { type, authorId, eventId, payload } = JSON.parse(e.original)
      assert.deepEqual([type, authorId, eventId], [expected, e.author_id, e.event_id])
      if (e === act) continue
      const row = fixture.opening.find(r => r.decisionId === eventId)
      assert.equal(e.login, 'queue-inspector')
      assert.deepEqual(payload, { stageId: act.event_id, actNumber: 'T15', rowNumber: row.rowNumber,
        lotId: row.lotId, number: 'QC-T15-' + row.rowNumber, inspectedOn: '2025-03-01',
        validity: 'valid', conclusion: 'positive', holdIds: [row.holdId] })
    }
    return { rows, originals }
  } finally {
    await db.end()
  }
}
