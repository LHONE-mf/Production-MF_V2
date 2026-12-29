import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { connect, hashPassword, migrate } from '../../server/dist/db.js'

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
  app = await start()
  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || '/usr/bin/chromium',
    args: ['--host-resolver-rules=MAP 10.0.2.2 127.0.0.1', '--no-proxy-server'],
  })
  const click = (page, name) => page.getByRole('button', { name, exact: true }).click()
  async function login(name) {
    const page = await browser.newPage()
    page.setDefaultTimeout(10000)
    await page.goto(origin)
    await page.locator('[name=organizationId]').fill(org)
    await page.locator('[name=login]').fill(name)
    await page.locator('[name=password]').fill(password)
    await click(page, 'Войти')
    await open(page, name)
    return page
  }
  async function open(page, name) {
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
    const endpoint = origin + path + (name === 'boss' ? '/confirm' : '')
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
    const first = page.waitForResponse(endpoint)
    await click(page, button)
    const ack = await (await first).json()
    await page.getByText('Нет квитанции запроса.', { exact: false }).waitFor()
    if (name === 'boss') {
      await page.getByText('Результат подтверждения неизвестен.', { exact: false }).waitFor()
      assert.equal(await page.getByText(/ожидает подтверждения|ещё не учтены/i).count(), 0)
    }
    await app.close()
    app = await start()
    await page.reload()
    await open(page, name)
    await page.getByText(Object.values(ack)[0], { exact: false }).first().waitFor()
    const replay = page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST')
    await click(page, 'Повторить исходный запрос')
    assert.deepEqual(await (await replay).json(), ack)
    await page.getByText('Повторить исходный запрос').waitFor({ state: 'detached' })
    assert.equal(attempts.length, 2)
    assert.ok(attempts[0][0])
    assert.deepEqual(attempts[0], attempts[1])
    return ack
  }

  const clerk = await login('keeper')
  const form = clerk.locator('.opening')
  await form.getByLabel('Номер акта').fill('TEST-1')
  for (const [i, quality] of ['blocked', 'unverified'].entries()) {
    if (i) await click(form, 'Добавить строку')
    const row = form.locator('form > fieldset').nth(i)
    await row.getByLabel('Строка акта').fill(String(i + 1))
    await row.getByLabel('Материал').selectOption(itemId)
    await row.getByLabel('Место хранения').selectOption(locationId)
    await row.getByLabel('Производитель').fill('Factory')
    await row.getByLabel('Номер партии').fill('LOT-' + i)
    await row.getByLabel('Изготовлено').fill('2025-01-01')
    await row.getByLabel('Срок годности').fill('2099-01-01T00:00')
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
    actNumber: 'TEST-1', rows: ['blocked', 'unverified'].map((quality, i) => ({
      rowNumber: i + 1, itemId, unit: 'g', locationId, manufacturer: 'Factory', lotNumber: 'LOT-' + i,
      manufacturedOn: '2025-01-01', originalExpiresAt: '2099-01-01T00:00:00.000Z', quality,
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
  assert.equal(await count('stock_movements'), 3)
  assert.equal(await count('quality_holds'), 3)
  assert.equal(await count('physical_actions'), 1)
  assert.equal(await count('incoming_quality_cases'), 0)
  const { positions, movements } = await read(chief, '/api/v1/inventory/snapshot')
  assert.deepEqual(movements, [])
  assert.deepEqual(positions.map(p => [p.packageCode, p.physicalQuantity, p.availableQuantity, p.qualityReason]).sort(), [
    ['box-00', '1.25', '0', 'opening_blocked'], ['box-01', '2.5', '0', 'opening_blocked'], ['box-10', '3', '0', 'opening_unverified'],
  ])
  assert.equal(await count('server_events'), 2)
  assert.equal(await count('production_orders'), 0)
  assert.equal(await count('lots'), 2)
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
  assert.equal(facts.rowCount, 3)
  for (const p of positions) {
    assert.deepEqual(facts.rows.find(f => f.id === p.positionId), { row_number: p.lotNumber === 'LOT-0' ? 1 : 2,
      id: p.positionId, quantity: p.physicalQuantity, reason: p.qualityReason })
    assert.equal(p.reservedQuantity, '0')
  }
  await click(clerk, 'Обновить статус акта')
  await clerk.getByText('Подтверждено с блокировкой · ' + confirmationId).waitFor()
  assert.equal(await clerk.locator('.opening form').count(), 0)
  console.log('A8.2 Chromium HTTPS: staged and confirmed, both ACKs lost, restarted, replayed once')
} finally {
  await browser?.close()
  await app?.close()
  await db.end()
  await owner.end()
}
