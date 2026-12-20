import assert from 'node:assert/strict'
import { connect, required } from '../../server/dist/db.js'

async function receivePackages(page, origin) {
  await page.getByRole('button', { name: 'Оформить поступление' }).click()
  const form = page.locator('form').filter({ hasText: 'Номер партии производителя' })
  await form.locator('select:not([name])').selectOption({ label: 'R3 · Сырьё 3' })
  await form.locator('[name=locationId]').selectOption({ label: 'Полка отправки' })
  await form.locator('[name=lotNumber]').fill('R3-v4')
  await form.locator('[name=supplier]').fill('Test')
  await form.getByText('Добавить упаковку', { exact: true }).click()
  for (const [i, grams] of ['60', '50'].entries()) {
    const row = form.locator('fieldset').nth(i)
    await row.getByLabel('Код').fill('R3-' + grams)
    await row.getByLabel('Вид').fill('Пакет')
    await row.getByLabel('Количество').fill(grams)
  }
  const inbound = page.waitForResponse(origin + '/api/v1/inventory/receipts')
  await form.getByText('Сохранить поступление', { exact: true }).click()
  const response = await inbound
  assert.equal(response.status(), 200)
  assert.equal((await response.json()).processingStatus, 'applied')
  await page.getByText('Поступление подтверждено сервером', { exact: true }).waitFor()
  return response.request().postDataJSON()
}

async function openWarehouse(browser, fixture) {
  const page = await browser.newPage()
  await page.goto(fixture.origin)
  await page.locator('[name=organizationId]').fill(fixture.organizationId)
  await page.locator('[name=login]').fill('queue-store')
  await page.locator('[name=password]').fill(fixture.password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  return page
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
    const page = await openWarehouse(browser, fixture)
    const inbound = await receivePackages(page, origin)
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
  const page = await openWarehouse(browser, fixture)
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
