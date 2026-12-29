import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { canonicalJson, hashSecret, connect, hashPassword, migrate } from '../../server/dist/db.js'

const state = process.argv[2]
assert.match(state, /^\/tmp\/mf-opening\.[a-zA-Z0-9]{8}$/)
const origin = 'https://10.0.2.2:38474'
const url = user => 'postgres://' + user + '@localhost/postgres?host=' + state
const owner = connect(url('fixture'))
const db = connect(url('mf_opening'))
const signingSecret = randomBytes(48)
async function start() {
  const { buildApp } = await import('../../server/dist/app.js')
  const app = await buildApp({
    db, environment: 'test', webOrigin: origin, signingSecret, webRoot: 'web/dist',
    https: { key: readFileSync(state + '/key'), cert: readFileSync(state + '/cert'), minVersion: 'TLSv1.2' },
  })
  await app.listen({ host: '127.0.0.1', port: 38474 })
  return app
}

let app, browser
try {
  await owner.query('CREATE ROLE mf_opening LOGIN')
  await migrate(owner, 'test', 'mf_opening')
  assert.deepEqual((await db.query(`
    SELECT current_user FROM pg_roles WHERE rolname=current_user AND NOT
    (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls)
  `)).rows, [{ current_user: 'mf_opening' }])
  const [org, store, keeper, boss, itemId, locationId] = Array.from({ length: 6 }, () => randomUUID())
  const password = 'Synthetic-Inventory-Only'
  await owner.query("INSERT INTO organizations VALUES ($1,'Opening TEST')", [org])
  await owner.query("INSERT INTO workshops VALUES ($1,$2,'склад')", [store, org])
  await owner.query(`INSERT INTO employees (id,org_id,login,name,role,password_hash,must_change_password)
    VALUES ($1,$3,'keeper','Keeper','warehouse',$4,false), ($2,$3,'boss','Chief','chief',$4,false),
    ($5,$3,'other','Other','warehouse',$4,false)`, [keeper, boss, org, await hashPassword(password), randomUUID()])
  await owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [org, keeper, store])
  await owner.query("INSERT INTO locations VALUES ($1,$2,$3,'Shelf')", [org, locationId, store])
  await owner.query("INSERT INTO items (org_id,id,sku,name,kind,unit,created_by) VALUES ($1,$2,'T','Test','raw','g',$3)",
    [org, itemId, keeper])
  const workshop = randomUUID()
  const outside = randomUUID()
  await owner.query("INSERT INTO workshops VALUES ($1,$2,'Workshop')", [workshop, org])
  await owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [org, keeper, workshop])
  await owner.query("INSERT INTO locations VALUES ($1,$2,$3,'Room')", [org, outside, workshop])
  const qaId = randomUUID()
  const foreign = randomUUID()
  await owner.query("INSERT INTO organizations VALUES ($1,'Foreign TEST')", [foreign])
  await owner.query(`INSERT INTO employees (id,org_id,login,name,role,password_hash,must_change_password)
    VALUES ($1,$2,'qa','Inspector','qa',$3,false), ($4,$5,'qa','Foreign','qa',$3,false)`,
    [qaId, org, await hashPassword(password), randomUUID(), foreign])
  await owner.query('INSERT INTO employee_workshops VALUES ($1,$2,$3)', [org, qaId, store])
  app = await start()
  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || '/usr/bin/chromium',
    args: ['--host-resolver-rules=MAP 10.0.2.2 127.0.0.1', '--no-proxy-server'],
  })
  const click = (page, name) => page.getByRole('button', { name, exact: true }).click()
  async function login(name, organization = org) {
    const page = await browser.newPage()
    page.setDefaultTimeout(10000)
    await page.goto(origin)
    await page.locator('[name=organizationId]').fill(organization)
    await page.locator('[name=login]').fill(name)
    await page.locator('[name=password]').fill(password)
    await click(page, 'Войти')
    await open(page, name)
    return page
  }
  async function open(page, name) {
    if (name === 'qa') return click(page, 'Обновить остатки ОТК')
    if (name === 'boss') await click(page, 'Склад')
    await click(page, 'Проверить статус акта')
  }
  const path = '/api/v1/inventory/opening'
  const read = (page, endpoint, stale = false) => page.evaluate(async ({ endpoint, stale }) => {
    const { csrfToken } = await (await fetch('/api/v1/auth/session')).json()
    const response = await fetch(endpoint, { headers: { 'X-CSRF-Token': stale ? 'stale' : csrfToken } })
    return response.ok ? response.json() : response.status
  }, { endpoint, stale })
  async function lost(page, name, button) {
    const endpoint = origin + path + (name === 'boss' ? '/confirm' : name === 'qa' ? '/quality' : '')
    const attempts = []
    page.on('request', r => {
      if (r.url() === endpoint && r.method() === 'POST') attempts.push([r.headers()['idempotency-key'], r.postData()])
    })
    await page.evaluate(url => {
      const send = window.fetch
      window.fetch = async (...args) => {
        const response = await send(...args)
        if (response.url !== url || response.status !== 201) return response
        await response.arrayBuffer()
        throw Error('Lost ACK')
      }
    }, endpoint)
    const first = page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST')
    await click(page, button)
    const ack = await (await first).json()
    if (name === 'qa') {
      await page.getByText(/Состояние неизвестно/).waitFor()
      assert.equal(await page.locator('.opening form').count(), 0)
      assert.ok(!await page.evaluate(() => JSON.stringify(localStorage).includes('QC-123')))
    } else await page.getByText('Нет квитанции запроса.', { exact: false }).waitFor()
    if (name === 'boss') {
      await page.getByText('Результат подтверждения неизвестен.', { exact: false }).waitFor()
      assert.equal(await page.getByText(/ожидает подтверждения|ещё не учтены/i).count(), 0)
    }
    await app.close()
    app = await start()
    await page.reload()
    await open(page, name)
    await page.getByText(Object.values(ack)[0], { exact: false }).first().waitFor()
    if (name === 'qa') {
      await page.getByText(/Доступно 1.25 g/).waitFor()
      assert.equal(await page.locator('.opening form').count(), 0)
      const available = await read(page, '/api/v1/inventory?lotId=' + target.lotId)
      assert.deepEqual(available.map(p => p.availableQuantity), ['1.25', '2.5'])
      // Hold back the old receipt until the stock has changed again.
      await page.evaluate(url => {
        const send = window.fetch
        window.fetch = async (...args) => {
          const result = await send(...args)
          if (result.url === url && result.status === 201) {
            await result.clone().arrayBuffer()
            await new Promise(resolve => { window.releaseAck = resolve })
          }
          return result
        }
      }, endpoint)
    }
    const replay = page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST')
    await click(page, 'Повторить исходный запрос')
    assert.deepEqual(await (await replay).json(), ack)
    if (name === 'qa') {
      await page.waitForFunction(() => !!window.releaseAck)
      await owner.query("INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,'opening_unverified')",
        [org, target.positionId])
      assert.equal(await page.locator('.opening li').count(), 0)
      await page.evaluate(() => window.releaseAck())
      await page.getByText('Решение ОТК зарегистрировано · ' + ack.decisionId).waitFor()
    }
    await page.getByText('Повторить исходный запрос').waitFor({ state: 'detached' })
    assert.equal(attempts.length, 2)
    assert.ok(attempts[0][0])
    assert.deepEqual(attempts[0], attempts[1])
    return ack
  }

  const clerk = await login('keeper')
  const form = clerk.locator('.opening')
  await form.getByLabel('Номер акта').fill('TEST-1')
  for (const [i, quality] of ['unverified', 'blocked', 'unverified'].entries()) {
    if (i) await click(form, 'Добавить строку')
    const row = form.locator('form > fieldset').nth(i)
    await row.getByLabel('Строка акта').fill(String(i + 1))
    await row.getByLabel('Материал').selectOption(itemId)
    await row.getByLabel('Место хранения').selectOption(locationId)
    await row.getByLabel('Производитель').fill('Factory')
    await row.getByLabel('Номер партии').fill('LOT-' + i)
    await row.getByLabel('Изготовлено').fill('2025-01-01')
    await row.getByLabel('Срок годности').fill(i === 2 ? '2025-02-01T00:00' : '2099-01-01T00:00')
    await row.getByLabel('Состояние').selectOption(quality)
    if (!i) await click(row, 'Добавить упаковку')
    for (const [j, amount] of (i ? ['3'] : ['1,25', '2.5']).entries()) {
      await row.getByLabel('Код').nth(j).fill('box-' + i + j)
      await row.getByLabel('Вид').nth(j).fill('Box')
      await row.getByLabel('Количество').nth(j).fill(amount)
    }
  }
  await click(form, 'Обновить статус акта')
  await form.getByLabel('Номер акта').waitFor()
  assert.equal(await form.getByLabel('Номер акта').inputValue(), 'TEST-1')
  await click(form, 'Сверить акт')
  await form.getByText(/3.75 g под ограничением/).waitFor()
  const count = async table => (await db.query('SELECT 1 FROM ' + table + ' WHERE org_id=$1', [org])).rowCount
  assert.equal(await count('server_events'), 0)
  await click(form, 'Вернуться к вводу')
  await form.getByLabel('Место хранения').first().selectOption(outside)
  await click(form, 'Сверить акт')
  const denied = clerk.waitForResponse(origin + path)
  await click(form, 'Передать неизменяемый акт')
  assert.equal((await denied).status(), 403)
  await form.getByRole('alert').waitFor()
  assert.equal(await count('server_events'), 0)
  await click(form, 'Обновить статус акта')
  await form.getByLabel('Место хранения').first().selectOption(locationId)
  assert.equal(await form.getByLabel('Номер акта').inputValue(), 'TEST-1')
  await click(form, 'Сверить акт')
  const { stageId } = await lost(clerk, 'keeper', 'Передать неизменяемый акт')
  assert.deepEqual(await read(clerk, path + '/receipt'), { stageId, confirmationId: null })
  assert.equal(await read(clerk, path), 403)
  assert.equal(await read(clerk, path + '/receipt', true), 403)
  const other = await login('other')
  assert.equal(await read(other, path + '/receipt'), 403)
  await other.getByRole('alert').first().waitFor()
  assert.equal(await other.locator('.opening form').count(), 0)
  const chief = await login('boss')
  await chief.getByText('Автор · ' + keeper).waitFor()
  await chief.getByText('Идентификатор акта · ' + stageId).waitFor()
  for (const text of ['3.75 g под ограничением', 'box-00 · Box · 1.25 g', 'box-01 · Box · 2.5 g', 'box-10 · Box · 3 g']) {
    await chief.getByText(text, { exact: false }).waitFor()
  }
  for (const table of ['stock_positions', 'stock_movements', 'physical_actions', 'quality_holds', 'lots']) assert.equal(await count(table), 0)
  const stage = await read(chief, path)
  assert.deepEqual(stage, { stageId, authorId: keeper, confirmationId: null, act: {
    actNumber: 'TEST-1', rows: ['unverified', 'blocked', 'unverified'].map((quality, i) => ({
      rowNumber: i + 1, itemId, unit: 'g', locationId, manufacturer: 'Factory', lotNumber: 'LOT-' + i,
      manufacturedOn: '2025-01-01', originalExpiresAt: i === 2 ? '2025-02-01T00:00:00.000Z' : '2099-01-01T00:00:00.000Z', quality,
      packaging: (i ? ['3'] : ['1.25', '2.5']).map((quantity, j) => ({ code: 'box-' + i + j, kind: 'Box', quantity })),
    })),
  } })
  assert.equal(await chief.evaluate(async ({ path, stageId }) => (await fetch(path + '/confirm', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'stale',
      'X-MF-Draft-Plan': '3', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ stageId }),
  })).status, { path, stageId }), 403)
  assert.equal(await count('stock_movements'), 0)
  assert.equal(await read(chief, path, true), 403)
  assert.equal(await read(chief, path + '/receipt'), 403)
  await chief.evaluate(() => {
    const channel = new BroadcastChannel('mf-session-changed')
    channel.postMessage(null)
    channel.close()
  })
  await chief.getByText('Заново проверьте статус акта и полномочия.').waitFor()
  assert.equal(await chief.getByText('Автор · ' + keeper).count(), 0)
  assert.equal(await chief.getByText('Подтвердить остатки с блокировкой').count(), 0)
  await click(chief, 'Обновить статус акта')
  await chief.getByText('Автор · ' + keeper).waitFor()
  const { confirmationId } = await lost(chief, 'boss', 'Подтвердить остатки с блокировкой')
  await chief.getByText('Подтверждено с блокировкой · ' + confirmationId).waitFor()
  assert.deepEqual(await read(clerk, path + '/receipt'), { stageId, confirmationId })
  assert.deepEqual(await read(chief, path), { ...stage, confirmationId })
  assert.equal(await count('stock_movements'), 4)
  assert.equal(await count('quality_holds'), 4)
  assert.equal(await count('physical_actions'), 1)
  assert.equal(await count('incoming_quality_cases'), 0)
  const { positions, movements } = await read(chief, '/api/v1/inventory/snapshot')
  assert.deepEqual(movements, [])
  assert.deepEqual(positions.map(p => [p.packageCode, p.physicalQuantity, p.availableQuantity, p.qualityReason]).sort(), [
    ['box-00', '1.25', '0', 'opening_unverified'], ['box-01', '2.5', '0', 'opening_unverified'], ['box-10', '3', '0', 'opening_blocked'],
    ['box-20', '3', '0', 'expired'],
  ])
  assert.equal(await count('server_events'), 2)
  assert.equal(await count('production_orders'), 0)
  assert.equal(await count('lots'), 3)
  const facts = await db.query(`SELECT r.row_number, p.id, m.quantity::text, h.reason
    FROM opening_rows r JOIN server_events s ON s.org_id=r.org_id AND s.event_id=r.stage_id
    JOIN stock_positions p USING (lot_id)
    JOIN quality_holds h ON h.org_id=p.org_id AND h.position_id=p.id
    JOIN stock_movements m ON m.org_id=p.org_id AND m.position_id=p.id
    JOIN physical_actions a ON a.org_id=m.org_id AND a.action_id=m.action_id
    JOIN server_events c ON c.org_id=a.org_id AND c.event_id=a.event_id
    WHERE r.org_id=$1 AND p.org_id=r.org_id AND r.stage_id=$2 AND r.act_number='TEST-1'
      AND s.kind='opening_staged' AND s.author_id=$3 AND c.author_id=$4 AND c.event_id=$5
      AND c.original::jsonb #>> '{payload,stageId}'=s.event_id::text AND c.kind='opening_inventory'
      AND m.action_id=c.event_id AND m.kind='opening_inventory' AND m.quantity=p.physical_quantity
      AND m.supplier IS NULL AND m.arrived_at IS NULL AND p.location_id=$6`,
    [org, stageId, keeper, boss, confirmationId, locationId])
  assert.equal(facts.rowCount, 4)
  for (const p of positions) {
    assert.deepEqual(facts.rows.find(f => f.id === p.positionId), { row_number: Number(p.lotNumber.at(-1)) + 1,
      id: p.positionId, quantity: p.physicalQuantity, reason: p.lotNumber === 'LOT-1' ? 'opening_blocked' : 'opening_unverified' })
    assert.equal(p.reservedQuantity, '0')
  }
  await click(clerk, 'Обновить статус акта')
  await clerk.getByText('Подтверждено с блокировкой · ' + confirmationId).waitFor()
  assert.equal(await clerk.locator('.opening form').count(), 0)
  const quality = path + '/quality'
  const target = positions.find(p => p.packageCode === 'box-00')
  const ledger = async () => (await db.query(`SELECT * FROM stock_movements ORDER BY id`)).rows
  const before = await ledger()
  const holds = await db.query(`SELECT h.id FROM quality_holds h JOIN stock_positions p
    ON (p.org_id,p.id)=(h.org_id,h.position_id) WHERE p.lot_id=$1 ORDER BY h.id`, [target.lotId])
  assert.equal(holds.rowCount, 2)
  for (const page of [clerk, chief]) assert.equal(await read(page, quality), 403)
  const stranger = await login('qa', foreign)
  await stranger.getByText('Нет доступных строк проведённого акта.').waitFor()
  assert.equal(await read(stranger, quality + '/' + target.lotId), 404)
  const qa = await login('qa')
  const panel = qa.locator('.opening')
  await panel.getByText(/Акт № TEST-1 · строка 1 · T Test/).waitFor()
  await panel.getByText(/Партия LOT-0 · Factory/).waitFor()
  await panel.getByText(/Начальный остаток заблокирован/).waitFor()
  await panel.getByText(/Срок годности истёк/).waitFor()
  assert.equal(await panel.locator('form').count(), 1)
  assert.equal(await read(qa, quality, true), 403)
  const fill = async date => {
    await panel.getByLabel('Номер протокола').fill('QC-123')
    await panel.getByLabel('Дата контроля').fill(date)
  }
  const submit = 'Подтвердить допуск по протоколу'
  await fill('2024-12-01')
  await click(panel, submit)
  assert.equal(await panel.locator('input:invalid').count(), 1)
  await panel.getByRole('checkbox').check()
  await click(panel, submit)
  await panel.getByText(/Проверьте протокол/).waitFor()
  assert.equal(await count('server_events'), 2)
  await fill('2025-03-01')
  await panel.getByRole('checkbox').check()
  const { decisionId } = await lost(qa, 'qa', submit)
  await panel.getByText(/box-00 .*Недоступно/).waitFor()
  await panel.getByText(/Доступно 2.5 g/).waitFor()
  assert.equal(await panel.locator('form').count(), 0)
  assert.equal(await panel.getByText(/Доступно 1.25 g/).count(), 0)
  const original = canonicalJson({ type: 'opening_quality_decided', eventId: decisionId, authorId: qaId,
    payload: { stageId, actNumber: 'TEST-1', rowNumber: 1, lotId: target.lotId, number: 'QC-123',
      inspectedOn: '2025-03-01', validity: 'valid', conclusion: 'positive', holdIds: holds.rows.map(h => h.id) } })
  assert.deepEqual((await db.query(`SELECT event_id,author_id,original,original_hash FROM server_events
    WHERE kind='opening_quality_decided'`)).rows, [{ event_id: decisionId, author_id: qaId, original, original_hash: hashSecret(original) }])
  assert.deepEqual(await ledger(), before)
  assert.equal(await count('physical_actions'), 1)
  assert.equal(await count('quality_holds'), 5)
  assert.deepEqual((await db.query(`SELECT h.position_id FROM transferable_quality_holds h
    JOIN stock_positions p ON (p.org_id,p.id)=(h.org_id,h.position_id)
    WHERE p.lot_id=$1 AND NOT (h.id=ANY($2::uuid[]))`, [target.lotId, holds.rows.map(h => h.id)])).rows,
  [{ position_id: target.positionId }])
  assert.equal((await db.query('SELECT FROM transferable_quality_holds WHERE id=ANY($1::uuid[])',
    [holds.rows.map(h => h.id)])).rowCount, 0)
  // A late successful read must not repopulate the screen after a session change.
  await qa.evaluate(url => {
    const send = window.fetch
    window.fetch = async (...args) => {
      const result = await send(...args)
      if (result.url === url) {
        const copy = new Response(await result.arrayBuffer())
        await new Promise(resolve => { window.releaseRead = resolve })
        return copy
      }
      return result
    }
  }, origin + quality)
  await click(panel, 'Обновить остатки ОТК')
  await qa.waitForFunction(() => !!window.releaseRead)
  await qa.evaluate(() => {
    const channel = new BroadcastChannel('mf-session-changed')
    channel.postMessage(null)
    channel.close()
  })
  await panel.getByText(/Заново проверьте полномочия/).waitFor()
  await qa.evaluate(() => window.releaseRead())
  assert.equal(await panel.locator('li').count(), 0)
  await owner.query('DELETE FROM employee_workshops WHERE employee_id=$1', [qaId])
  await qa.reload()
  await open(qa, 'qa')
  await panel.getByText('Нет доступных строк проведённого акта.').waitFor()
  console.log('A8.2 QC: scoped, corrected, lost ACK, replay after new hold, original and ledger verified')
  console.log('A8.2 Chromium HTTPS: staged and confirmed, both ACKs lost, restarted, replayed once')
} finally {
  await browser?.close()
  await app?.close()
  await db.end()
  await owner.end()
}
