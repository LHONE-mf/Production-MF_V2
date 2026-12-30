export async function openInventory(browser, fixture, login = 'queue-store') {
  const page = await browser.newPage()
  await page.goto(fixture.origin)
  await page.locator('[name=organizationId]').fill(fixture.organizationId)
  await page.locator('[name=login]').fill(login)
  await page.locator('[name=password]').fill(fixture.password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByText('Выйти', { exact: true }).waitFor()
  return page
}

export async function fillRow(form, i, { itemId, locationId, lotNumber, quality, expired, packs }) {
  const click = (target, name) => target.getByRole('button', { name, exact: true }).click()
  if (i) await click(form, 'Добавить строку')
  const row = form.locator('form > fieldset').nth(i)
  await row.getByLabel('Строка акта').fill(String(i + 1))
  await row.getByLabel('Материал').selectOption(itemId)
  await row.getByLabel('Место хранения').selectOption(locationId)
  await row.getByLabel('Производитель').fill('Factory')
  await row.getByLabel('Номер партии').fill(lotNumber)
  await row.getByLabel('Изготовлено').fill('2025-01-01')
  await row.getByLabel('Срок годности').fill(expired ? '2025-02-01T00:00' : '2099-01-01T00:00')
  await row.getByLabel('Состояние').selectOption(quality)

  for (const [j, [code, amount]] of packs.entries()) {
    if (j) await click(row, 'Добавить упаковку')
    await row.getByLabel('Код').nth(j).fill(code)
    await row.getByLabel('Вид').nth(j).fill('Box')
    await row.getByLabel('Количество').nth(j).fill(amount)
  }
}
