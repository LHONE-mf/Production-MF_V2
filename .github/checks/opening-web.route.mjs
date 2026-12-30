import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { connect, required } from '../../server/dist/db.js'
import { fillRow, openInventory } from './opening-web.form.mjs'

async function post(page, name, path, scope = page) {
  const sent = page.waitForResponse(r => r.url() === path && r.request().method() === 'POST')
  await scope.getByRole('button', { name, exact: true }).click()
  const response = await sent
  assert.equal(response.status(), 201)
  return response.json()
}

export async function openStock(fixture, locationId, item, itemB) {
  const browser = await chromium.launch({
    executablePath: required('CHROME_BIN'),
    args: ['--host-resolver-rules=MAP 10.0.2.2 127.0.0.1', '--no-proxy-server'],
  })
  const db = connect(required('DATABASE_URL'))
  try {
    const path = fixture.origin + '/api/v1/inventory/opening'
    const keeper = await openInventory(browser, fixture)
    await keeper.getByText('Проверить статус акта', { exact: true }).click()
    const form = keeper.locator('.opening')
    await form.getByLabel('Номер акта').fill('T15')
    const lines = [[item, 'Android mix', '0.4'], [itemB, 'Android mix B', '1.6'], [item, 'Blocked', '3']]
    for (const [i, [itemId, lotNumber, quantity]] of lines.entries()) {
      await fillRow(form, i, { itemId, locationId, lotNumber, quality: i === 2 ? 'blocked' : 'unverified',
        packs: [[lotNumber, quantity]] })
    }
    await form.getByText('Сверить акт', { exact: true }).click()
    const { stageId } = await post(keeper, 'Передать неизменяемый акт', path)
    const chief = await openInventory(browser, fixture, 'queue-chief')
    await chief.getByRole('button', { name: 'Склад', exact: true }).click()
    await chief.getByText('Проверить статус акта', { exact: true }).click()
    await chief.getByText('Идентификатор акта · ' + stageId).waitFor()
    const { confirmationId } = await post(chief, 'Подтвердить остатки с блокировкой', path + '/confirm')
    const rows = await openingRows(db, fixture)
    assert.equal(rows.length, 3)
    const qa = await openInventory(browser, fixture, 'queue-inspector')
    await qa.getByText('Обновить остатки ОТК', { exact: true }).click()
    await qa.locator('.opening').getByText(/Начальный остаток заблокирован/).waitFor()
    for (const [i, row] of rows.entries()) {
      const [itemId, code, quantity] = lines[i]
      assert.deepEqual([row.stageId, row.confirmationId, row.rowNumber, row.itemId, row.packageCode, row.quantity,
        row.active, row.reason, row.decisionId], [stageId, confirmationId, i + 1, itemId, code, quantity,
        true, i === 2 ? 'opening_blocked' : 'opening_unverified', null])
      const line = qa.locator('.opening li').filter({ hasText: 'строка ' + row.rowNumber + ' ·' })
      await line.getByText('Акт ' + stageId + ' · партия ' + row.lotId).waitFor()
      if (i === 2) {
        assert.equal(await line.locator('form').count(), 0)
        continue
      }
      await line.getByLabel('Номер протокола').fill('QC-T15-' + row.rowNumber)
      await line.getByLabel('Дата контроля').fill('2025-03-01')
      await line.getByRole('checkbox').check()
      const { decisionId } = await post(qa, 'Подтвердить допуск по протоколу', path + '/quality', line)
      await line.getByText('Решение ОТК зарегистрировано · ' + decisionId).waitFor()
      await line.getByText('Доступно ' + quantity + ' kg').waitFor()
      row.decisionId = decisionId
      row.active = false
    }
    assert.deepEqual(await openingRows(db, fixture), rows)
    console.error('T15 Chromium opening, chief, QC and blocked control', rows)
    return rows
  } finally {
    await db.end()
    await browser.close()
  }
}

export async function openingRows(db, fixture) {
  const { rows } = await db.query(`SELECT r.stage_id AS "stageId", r.row_number AS "rowNumber",
      r.lot_id AS "lotId", l.item_id AS "itemId", u.id AS "handlingUnitId", u.code AS "packageCode",
      p.id AS "positionId", m.id AS "movementId", m.action_id AS "confirmationId", trim_scale(m.quantity)::text AS quantity,
      h.id AS "holdId", h.reason, t.id IS NOT NULL AS active, q.event_id AS "decisionId"
    FROM opening_rows r JOIN lots l ON (l.org_id,l.id)=(r.org_id,r.lot_id)
    JOIN stock_positions p ON (p.org_id,p.lot_id)=(r.org_id,r.lot_id)
    JOIN handling_units u ON (u.org_id,u.id)=(p.org_id,p.handling_unit_id)
    JOIN stock_movements m ON (m.org_id,m.position_id,m.action_id)=(p.org_id,p.id,l.created_event_id)
    JOIN quality_holds h ON (h.org_id,h.position_id)=(p.org_id,p.id)
    LEFT JOIN transferable_quality_holds t ON t.org_id=h.org_id AND t.id=h.id
    LEFT JOIN server_events q ON q.org_id=r.org_id AND q.kind='opening_quality_decided'
      AND q.original::jsonb->'payload' @> jsonb_build_object('lotId',r.lot_id,'number','QC-T15-'||r.row_number,
        'inspectedOn','2025-03-01','holdIds',jsonb_build_array(h.id))
    WHERE r.org_id=$1 AND r.act_number='T15' AND m.kind='opening_inventory'
      AND m.supplier IS NULL AND m.arrived_at IS NULL
    ORDER BY r.row_number`, [fixture.organizationId])
  return rows
}
