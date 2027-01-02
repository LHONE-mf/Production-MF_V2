import { Reconciliation } from './mixing/Reconciliation'
import { OpeningQuality } from './warehouse/OpeningQuality'
import { OpeningInventory } from './warehouse/OpeningInventory'
import { ProductionQuality } from './mixing/ProductionQuality'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { TechCards } from './TechCards'
import { RequestError, request } from './api'
import { Originals } from './Originals'
import { OrderPlanFields, ProductionOrders, orderReferences, ordersPath } from './ProductionOrders'
import type { Planning, References } from './ProductionOrders'
import { itemKinds } from './warehouse-model'
import type { CatalogItem, Inventory, WarehouseDispatchReceipt, WarehouseMaterialRequest, WarehousePackageOption } from './warehouse-model'
import { IncomingQuality, ReceiptForm, qualityReasons } from './warehouse/IncomingQuality'
import './style.css'

const roleLabels = {
  chief: 'Начальник производства', technologist: 'Технолог', supervisor: 'Мастер',
  operator: 'Оператор', warehouse: 'Кладовщик', qa: 'ОТК',
}
const deviceLabels = { pending: 'Ожидает одобрения', approved: 'Одобрено', revoked: 'Доступ закрыт' }
const employeeRoles = Object.entries(roleLabels).filter(([role]) => role !== 'chief')
type Role = keyof typeof roleLabels
type Employee = { employeeId: string; name: string; role: Role; workshopIds: string[]; blocked: boolean }
type Device = { deviceId: string; status: keyof typeof deviceLabels; approvalEpoch: number }
type Workshop = { workshopId: string; code: string }
type Session = { status: 'active' | 'password_change_required'; csrfToken: string; role: Role }
type DraftSpec = {
  title: string; description: string; proposedItems?: CatalogItem[]; orderPlan?: Planning;
  projectParameters?: { version: 1; projectCode?: string; notes?: string };
}
type Draft = { draftId: string; revision: number; spec: DraftSpec }
type Environment = { environment: 'test' | 'production' }

function notifySessionChange() {
  const channel = new BroadcastChannel('mf-session-changed')
  channel.postMessage(null)
  channel.close()
}

function App() {
  const [env, setEnv] = useState<Environment>()
  const [session, setSession] = useState<Session | null | undefined>(undefined)
  const [employees, setEmployees] = useState<Employee[]>([])
  const [workshops, setWorkshops] = useState<Workshop[]>([])
  const [devices, setDevices] = useState<Device[]>([])
  const [catalog, setCatalog] = useState<CatalogItem[]>()
  const [inventory, setInventory] = useState<Inventory>()
  const [tab, setTab] = useState<'reconciliation' | 'employees' | 'devices' | 'drafts' | 'catalog' | 'inventory' | 'cards' | 'quality' | 'rechecks' | 'productionQuality' | 'density' | 'orders'>('employees')
  const [receiptFiles, setReceiptFiles] = useState<string>()
  const [damagePosition, setDamagePosition] = useState<string>()
  const [edit, setEdit] = useState<string>()
  const [reset, setReset] = useState<string>()
  const [decide, setDecide] = useState<{ deviceId: string; status: 'approved' | 'revoked' }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  function closeSession() {
    setSession(null)
    setEmployees([])
    setWorkshops([])
    setDevices([])
    setCatalog(undefined)
    setInventory(undefined)
    setReceiptFiles(undefined)
    setDamagePosition(undefined)
    setEdit(undefined)
    setReset(undefined)
    setDecide(undefined)
    setTab('employees')
  }

  function handleError(problem: unknown) {
    if (problem instanceof RequestError && problem.status === 401) closeSession()
    setError(problem instanceof Error ? problem.message : 'Запрос не выполнен')
  }

  async function loadSession() {
    setEnv(await request<Environment>('/environment'))
    try {
      setSession(await request<Session>('/auth/session'))
    } catch (problem) {
      if (problem instanceof RequestError && problem.status === 401) setSession(null)
      else throw problem
    }
  }

  async function refresh() {
    const [nextEmployees, nextWorkshops, nextDevices] = await Promise.all([
      request<Employee[]>('/employees'), request<Workshop[]>('/workshops'), request<Device[]>('/devices'),
    ])
    setEmployees(nextEmployees)
    setWorkshops(nextWorkshops)
    setDevices(nextDevices)
  }

  async function loadCatalog() {
    setCatalog((await request<{ items: CatalogItem[] }>('/items')).items)
  }

  async function loadInventory() {
    setInventory(await request<Inventory>('/inventory/snapshot'))
  }

  useEffect(() => { void loadSession().catch(handleError) }, [])
  useEffect(() => {
    if (session?.status !== 'active') return
    if (session.role === 'chief') void refresh().catch(handleError)
    else if (session.role === 'technologist') setTab('orders')
    else {
      setTab(session.role === 'qa' ? 'quality' : 'inventory')
      void Promise.all([loadInventory(), loadCatalog()]).catch(handleError)
    }
  }, [session])

  async function run(action: () => Promise<unknown>, success = '') {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await action()
      setNotice(success)
    } catch (problem) {
      handleError(problem)
    } finally {
      setBusy(false)
    }
  }

  function submit(action: (data: FormData, form: HTMLFormElement) => Promise<unknown>, success?: string) {
    return (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      const form = event.currentTarget
      const data = new FormData(form)
      void run(() => action(data, form), success)
    }
  }

  async function mutate(path: string, method: string, body: object) {
    await request(path, { method, body, csrf: session?.csrfToken, idempotent: true })
    await refresh()
  }

  const workshopLabel = (id: string) => workshops.find(workshop => workshop.workshopId === id)?.code ?? id
  const passwordHelp = 'От 12 до 128 символов'

  return <>
    <header>
      <div className="header-inner">
        <span className="brand">Production MF V2</span>
        {env && <span className={env.environment === 'test' ? 'environment test' : 'environment'}>
          {env.environment === 'test' ? 'Test' : 'Production'}
        </span>}
        {session && <button className="secondary logout" disabled={busy} onClick={() => void run(async () => {
          await request('/auth/logout', { method: 'POST', csrf: session.csrfToken })
          notifySessionChange()
          closeSession()
        })}>Выйти</button>}
      </div>
    </header>
    <main className={session?.status === 'active' ? 'workspace' : 'auth'}>
      {error && <p className="feedback error" role="alert">{error}</p>}
      {notice && <p className="feedback" role="status">{notice}</p>}
      {session === undefined && (error
        ? <button onClick={() => void run(loadSession)} disabled={busy}>Повторить подключение</button>
        : <p role="status">Подключение к серверу…</p>)}
      {session === null && <Card title="Вход в Production MF V2">
        <form onSubmit={submit(async (data, form) => {
          setSession(await request<Session>('/auth/login', { method: 'POST', body: Object.fromEntries(data) }))
          notifySessionChange()
          form.reset()
        })}>
          <label>Идентификатор организации<input name="organizationId" required autoCapitalize="none" spellCheck={false} /></label>
          <label>Логин<input name="login" required autoComplete="username" autoCapitalize="none" spellCheck={false} /></label>
          <label>Пароль<input name="password" required type="password" autoComplete="current-password" /></label>
          <button disabled={busy}>Войти</button>
        </form>
      </Card>}
      {session?.status === 'password_change_required' && <Card title="Установите личный пароль">
        <form onSubmit={submit(async (data, form) => {
          if (data.get('newPassword') !== data.get('confirmation')) throw new Error('Пароли не совпадают')
          setSession(await request<Session>('/auth/password', {
            method: 'POST', csrf: session.csrfToken, body: { newPassword: data.get('newPassword') },
          }))
          notifySessionChange()
          form.reset()
        })}>
          <label>Новый пароль<input name="newPassword" type="password" autoComplete="new-password" minLength={12} maxLength={128} required /><small>{passwordHelp}</small></label>
          <label>Повторите пароль<input name="confirmation" type="password" autoComplete="new-password" required /></label>
          <button disabled={busy}>Сохранить пароль</button>
        </form>
      </Card>}
      {session?.status === 'active' && <>
        <div className="section-bar">
          <nav aria-label="Управление">
            {session.role === 'chief' && <>
            <button className={tab === 'reconciliation' ? 'selected' : 'secondary'} onClick={() => setTab('reconciliation')}>Сверки</button>
            <button className={tab === 'employees' ? 'selected' : 'secondary'} aria-pressed={tab === 'employees'} onClick={() => setTab('employees')}>Сотрудники</button>
            <button className={tab === 'devices' ? 'selected' : 'secondary'} aria-pressed={tab === 'devices'} onClick={() => setTab('devices')}>Устройства</button>
            <button className={tab === 'drafts' ? 'selected' : 'secondary'} aria-pressed={tab === 'drafts'} onClick={() => setTab('drafts')}>Личные черновики ПЗ</button>
            <button className={tab === 'catalog' ? 'selected' : 'secondary'} aria-pressed={tab === 'catalog'} onClick={() => {
              setTab('catalog')
              void run(loadCatalog)
            }} disabled={busy}>Номенклатура</button>
            </>}
            {(session.role === 'chief' || session.role === 'technologist') && <button className={tab === 'orders' ? 'selected' : 'secondary'}
              aria-pressed={tab === 'orders'} onClick={() => setTab('orders')}>ПЗ</button>}
            {session.role !== 'technologist' && <button className={tab === 'inventory' ? 'selected' : 'secondary'} aria-pressed={tab === 'inventory'} onClick={() => {
              setTab('inventory')
              void run(async () => Promise.all([loadInventory(), loadCatalog()]))
            }} disabled={busy}>Склад</button>}
            {(session.role === 'chief' || session.role === 'technologist') && <button className={tab === 'cards' ? 'selected' : 'secondary'} aria-pressed={tab === 'cards'}
              onClick={() => setTab('cards')} disabled={busy}>Техкарты</button>}
            {(session.role === 'chief' || session.role === 'qa') && <button className={tab === 'quality' ? 'selected' : 'secondary'}
              aria-pressed={tab === 'quality'} disabled={busy} onClick={() => {
                setTab('quality')
                void run(async () => Promise.all([loadCatalog(), loadInventory()]))
              }}>Входной контроль</button>}
          {['qa', 'chief'].includes(session.role) && <button aria-pressed={tab === 'density'} disabled={busy}
            onClick={() => setTab('density')}>Исправления плотности</button>}
          {session.role === 'qa' && <button aria-pressed={tab === 'productionQuality'} disabled={busy} onClick={() => setTab('productionQuality')}>Производственный контроль</button>}
          </nav>
          {['qa', 'chief', 'technologist'].includes(session.role) && <button aria-pressed={tab === 'rechecks'} disabled={busy}
            onClick={() => setTab('rechecks')}>Повторный контроль</button>}
          {tab !== 'density' && tab !== 'rechecks' && tab !== 'productionQuality' && tab !== 'drafts' && tab !== 'cards' && tab !== 'quality' && tab !== 'orders' && session.role !== 'technologist' && <button className="secondary" onClick={() => void run(
            tab === 'catalog' ? loadCatalog : tab === 'inventory' ? loadInventory : refresh,
          )} disabled={busy}>Обновить</button>}
        </div>
        {tab === 'reconciliation' && session.role === 'chief' && <Reconciliation key={session.csrfToken} csrf={session.csrfToken} run={run} busy={busy} />}
        {tab === 'drafts' && session.role === 'chief' && <PersonalDraft csrf={session.csrfToken} busy={busy} submit={submit} run={run}
          openOrders={() => setTab('orders')} />}
        {tab === 'orders' && <ProductionOrders key={session.csrfToken} chief={session.role === 'chief'} busy={busy} read={request} run={run}
          queueSession={session.role === 'chief' ? session.csrfToken : undefined}
          write={(path, body, idempotencyKey) => request(path, { method: 'POST', csrf: session.csrfToken, body, idempotencyKey })} />}
        {tab === 'cards' && <TechCards busy={busy} read={request} run={run} submit={submit} write={(path, body, idempotencyKey) =>
          request(path, { method: 'POST', body, csrf: session.csrfToken, idempotencyKey })} />}
        {tab === 'catalog' && <Card title="Номенклатура">
          {catalog?.length === 0 && <p className="muted">В общей номенклатуре пока нет позиций.</p>}
          {catalog && <ul className="records">{catalog.map(item => <li key={item.itemId}>
            <strong>{item.name}</strong>
            <p className="muted">{item.sku} · {itemKinds[item.kind]} · {item.unit}</p>
          </li>)}</ul>}
        </Card>}
        {tab === 'rechecks' && <ProductionQuality key={session.csrfToken} csrf={session.csrfToken} repeatRole={session.role} />}
        {tab === 'density' && ['qa', 'chief'].includes(session.role) && <ProductionQuality key={session.csrfToken} csrf={session.csrfToken} density />}
        {tab === 'productionQuality' && session.role === 'qa' && <ProductionQuality key={session.csrfToken} csrf={session.csrfToken} />}
        {tab === 'quality' && session.role === 'qa' && <OpeningQuality key={session.csrfToken} csrf={session.csrfToken} />}
        {tab === 'quality' && <IncomingQuality key={session.role} isQa={session.role === 'qa'} busy={busy} read={request}
          run={run} submit={submit} items={catalog ?? []} positions={inventory?.positions ?? []}
          send={(method, path, body) => request(path, { method, body, csrf: session.csrfToken })}
          write={(path, body, idempotencyKey) => request(path, { method: 'POST', body, csrf: session.csrfToken, idempotencyKey })} />}
        {tab === 'inventory' && inventory && <>
          {(session.role === 'warehouse' || session.role === 'chief') && <OpeningInventory key={session.csrfToken}
            chief={session.role === 'chief'} csrf={session.csrfToken} items={catalog ?? []} locations={inventory.locations}
            refresh={() => void run(loadInventory)} />}
          {session.role === 'warehouse' && <WarehouseMaterialRequests key={session.csrfToken}
            snapshot={inventory} items={catalog ?? []} csrf={session.csrfToken} />}
          {session.role === 'warehouse' && <ReceiptForm items={catalog ?? []} locations={inventory.locations} busy={busy}
            submit={submit} write={async (body, key) => {
              await request('/inventory/receipts', { method: 'POST', body, csrf: session.csrfToken, idempotencyKey: key })
              setReceiptFiles(key)
              await loadInventory()
            }} />}
          {receiptFiles && <Card title="Документы поступления">
            <Originals key={receiptFiles} caseId={receiptFiles} canUpload={session.role === 'warehouse'} busy={busy}
              run={run} read={request} send={(method, path, body) => request(path, { method, body, csrf: session.csrfToken })} />
            <button className="secondary" disabled={busy} onClick={() => setReceiptFiles(undefined)}>Закрыть документы</button>
          </Card>}
          <Card title="Остатки по упаковкам">
            <p className="muted">Снимок на {new Date(inventory.asOf).toLocaleString('ru-RU')}</p>
            {inventory.positions.length === 0 && <p>Подтверждённых остатков пока нет.</p>}
            <ul className="records">{inventory.positions.map(row => <li key={row.positionId}>
              <strong>{row.name} · {row.sku}</strong>
              <p className="muted">{row.lotNumber} · {row.packageCode} · {row.locationCode}</p>
              <p>Физически {row.physicalQuantity} · Зарезервировано {row.reservedQuantity} · Доступно {row.availableQuantity} {row.unit}</p>
              {row.roomReceipts?.map(receipt => <details key={receipt.receiptId}>
                <summary>Принято в комнату {receipt.receivedQuantity} {row.unit}</summary>
                <p>Передача {receipt.transferId}<br />Приёмка {receipt.receiptId}</p>
              </details>)}
              {Number(row.isolatedQuantity) > 0 && <p>Изолировано из-за повреждений {row.isolatedQuantity} {row.unit}</p>}
              {row.warehouseDamaged
                ? <span className="badge warning">Упаковка повреждена</span>
                : row.qualityReason && <span className="badge warning">{qualityReasons[row.qualityReason] ?? 'Выдача заблокирована'}</span>}
              {session.role === 'warehouse' && row.canMarkWarehouseDamage && (damagePosition === row.positionId
                ? <form className="inline-form" onSubmit={submit(async data => {
                  await request('/inventory/positions/' + row.positionId + '/damage', {
                    method: 'POST', csrf: session.csrfToken, idempotent: true,
                    body: { description: String(data.get('description') ?? '').trim() },
                  })
                  setDamagePosition(undefined)
                  await loadInventory()
                }, 'Повреждение отмечено. Упаковка исключена из выдачи.')}>
                  <label>Описание повреждения<textarea name="description" required maxLength={800} disabled={busy} /></label>
                  <button disabled={busy}>Подтвердить повреждение</button>
                  <button type="button" className="secondary" disabled={busy} onClick={() => setDamagePosition(undefined)}>Отмена</button>
                </form>
                : <button type="button" className="secondary" disabled={busy}
                  onClick={() => setDamagePosition(row.positionId)}>Отметить повреждение</button>)}
            </li>)}</ul>
          </Card>
          <Card title="Места хранения">
            <ul className="records">{inventory.locations.map(location => <li key={location.locationId}>
              {location.code}{session.role === 'chief' && ' · ' + workshopLabel(location.workshopId)}
            </li>)}</ul>
            {session.role === 'chief' && <form onSubmit={submit(async (data, form) => {
              await request('/inventory/locations', { method: 'POST', csrf: session.csrfToken, idempotent: true,
                body: { workshopId: data.get('workshopId'), code: data.get('code') } })
              form.reset()
              await loadInventory()
            }, 'Место хранения создано')}>
              <label>Участок<select name="workshopId" required>
                {workshops.map(workshop => <option key={workshop.workshopId} value={workshop.workshopId}>{workshop.code}</option>)}
              </select></label>
              <label>Место хранения<input name="code" required maxLength={120} /></label>
              <button disabled={busy || workshops.length === 0}>Добавить место хранения</button>
            </form>}
          </Card>
          <Card title="Последние движения">
            {inventory.movements.length === 0 && <p>Подтверждённых движений пока нет.</p>}
            <ul className="records">{inventory.movements.map(row => <li key={row.movementId}>
              <strong>Поступление · {row.packageCode} · {row.quantity}</strong>
              <p className="muted">{new Date(row.arrivedAt).toLocaleString('ru-RU')} · {row.supplier} · {row.locationCode}</p>
              {row.supplierCharacteristics?.map((fact, index) => <p key={index}>{fact.name} · {fact.value ?? 'Нет значения'} {fact.unit}</p>)}
              {row.incomingCaseId && <button className="secondary" disabled={busy}
                onClick={() => setReceiptFiles(row.incomingCaseId ?? undefined)}>Документы поступления</button>}
            </li>)}</ul>
          </Card>
        </>}
        {tab === 'employees' && session.role === 'chief' && <div className="employee-layout">
          <Card title="Сотрудники">
            {employees.length === 0 && <p className="muted">Список пока пуст.</p>}
            <ul className="records">{employees.map(employee => {
              const id = employee.employeeId
              return <li key={id}>
                <div className="record-heading">
                  <div><strong>{employee.name}</strong><p className="muted">{roleLabels[employee.role]}{employee.workshopIds.length > 0 && ' · ' + employee.workshopIds.map(workshopLabel).join(', ')}</p></div>
                  <span className={employee.blocked ? 'badge warning' : 'badge'}>{employee.blocked ? 'Заблокирован' : 'Активен'}</span>
                </div>
                <div className="actions">
                  {employee.role !== 'chief' && <>
                    <button className="secondary" disabled={busy} onClick={() => { setEdit(edit === id ? undefined : id); setReset(undefined) }}>Роль и участки</button>
                    <button className={employee.blocked ? 'secondary' : 'danger'} disabled={busy} onClick={() => {
                      if (employee.blocked || window.confirm(`Заблокировать сотрудника «${employee.name}» и отозвать его сессии?`)) {
                        void run(() => mutate('/employees/' + id, 'PATCH', { blocked: !employee.blocked }), 'Статус сотрудника обновлён')
                      }
                    }}>{employee.blocked ? 'Разблокировать' : 'Заблокировать'}</button>
                  </>}
                  {employee.role !== 'chief' && <button className="secondary" disabled={busy} onClick={() => { setReset(reset === id ? undefined : id); setEdit(undefined) }}>Сбросить пароль</button>}
                </div>
                {edit === id && <form className="inline-form" onSubmit={submit(async data => {
                  await mutate('/employees/' + id, 'PATCH', { role: data.get('role'), workshopIds: data.getAll('workshopIds') })
                  setEdit(undefined)
                }, 'Роль и участки сохранены')}>
                  <RoleField current={employee.role} />
                  <WorkshopFields workshops={workshops} selected={employee.workshopIds} />
                  <button disabled={busy}>Сохранить</button>
                </form>}
                {reset === id && <form className="inline-form" onSubmit={submit(async (data, form) => {
                  await mutate('/employees/' + id + '/password-reset', 'POST', { temporaryPassword: data.get('temporaryPassword') })
                  form.reset()
                  setReset(undefined)
                }, 'Сессии отозваны. Передайте сотруднику временный пароль лично.')}>
                  <TemporaryPassword />
                  <button disabled={busy}>Подтвердить сброс</button>
                </form>}
              </li>
            })}</ul>
          </Card>
          <Card title="Новый сотрудник">
            <form onSubmit={submit(async (data, form) => {
              await mutate('/employees', 'POST', {
                name: data.get('name'), login: data.get('login'), role: data.get('role'),
                temporaryPassword: data.get('temporaryPassword'), workshopIds: data.getAll('workshopIds'),
              })
              form.reset()
            }, 'Сотрудник создан. Передайте ему логин и временный пароль лично.')}>
              <label>Имя<input name="name" required maxLength={120} /></label>
              <label>Логин<input name="login" required maxLength={64} autoComplete="off" autoCapitalize="none" /></label>
              <RoleField current="operator" />
              <WorkshopFields workshops={workshops} selected={[]} />
              <TemporaryPassword />
              <button disabled={busy}>Создать сотрудника</button>
            </form>
          </Card>
        </div>}
        {tab === 'devices' && <Card title="Android-устройства">
          {devices.length === 0 && <p className="muted">Запросов на регистрацию пока нет.</p>}
          <ul className="records">{devices.map(device => {
            const approved = device.status === 'approved'
            const pending = device.status === 'pending'
            const decision = decide?.deviceId === device.deviceId ? decide.status : undefined
            const selectDecision = (status: 'approved' | 'revoked') =>
              setDecide(decision === status ? undefined : { deviceId: device.deviceId, status })
            return <li key={device.deviceId}>
              <div className="record-heading">
                <code>{device.deviceId}</code>
                <span className={approved ? 'badge' : 'badge warning'}>{deviceLabels[device.status]}</span>
              </div>
              <div className="actions">
                {!approved && <button className="secondary" disabled={busy} onClick={() => selectDecision('approved')}>
                  {pending ? 'Одобрить' : 'Одобрить повторно'}
                </button>}
                {(pending || approved) && <button className="danger" disabled={busy} onClick={() => selectDecision('revoked')}>
                  {pending ? 'Отклонить' : 'Отозвать'}
                </button>}
              </div>
              {decision && <form key={decision} className="inline-form" onSubmit={submit(async data => {
                await mutate(`/devices/${device.deviceId}/decision`, 'POST', {
                  status: decision, reason: data.get('reason'),
                })
                setDecide(undefined)
              }, decision === 'approved' ? 'Устройство одобрено' : pending ? 'Запрос отклонён' : 'Разрешение устройства отозвано')}>
                <label>Причина<textarea name="reason" required maxLength={300} />{approved && decision === 'revoked' && <small>При утрате укажите, какие данные могли остаться на устройстве.</small>}</label>
                <button disabled={busy}>{decision === 'approved' ? 'Подтвердить одобрение' : pending ? 'Подтвердить отклонение' : 'Подтвердить отзыв'}</button>
              </form>}
            </li>
          })}</ul>
        </Card>}
      </>}
    </main>
  </>
}

function PersonalDraft({ csrf, busy, submit, run, openOrders }: {
  csrf: string
  busy: boolean
  run: (action: () => Promise<unknown>, success?: string) => Promise<void>
  openOrders: () => void
  submit: (action: (data: FormData, form: HTMLFormElement) => Promise<unknown>, success?: string) => (event: FormEvent<HTMLFormElement>) => void
}) {
  const [draft, setDraft] = useState<Draft>()
  const [proposed, setProposed] = useState<CatalogItem[]>()
  const [references, setReferences] = useState<References>()
  const [personal, setPersonal] = useState<{ draftId: string; title: string; orderId: string | null }[]>([])
  const [planning, setPlanning] = useState<Planning>()
  type Proposal = { stages: string[]; choices: {
    positionId: string; quantity: string; unit: string; name: string; lotNumber: string; packageCode: string;
    workshopCode: string; locationCode: string; availableQuantity: string
  }[] }
  const [proposal, setProposal] = useState<Proposal>()
  const [validation, setValidation] = useState<string>()
  const [dirty, setDirty] = useState(false)
  const [force, setForce] = useState(false)
  const submission = useRef<{ fingerprint: string; key: string; orderId: string }>(undefined)
  const syncPersonal = async () => setPersonal(await request<typeof personal>(ordersPath + '/drafts'))
  useEffect(() => { void run(async () => {
    const [available] = await Promise.all([orderReferences(request), syncPersonal()])
    setReferences(available)
  }) }, [])
  const pending = useRef<{ fingerprint: string; key: string }>(undefined)
  const route = (id: string) => '/production-orders/drafts/' + encodeURIComponent(id)
  function useDraft(next: Draft) {
    setDraft(next)
    setProposed(next.spec.proposedItems)
    setPlanning(next.spec.orderPlan)
    setProposal(undefined)
    setValidation(undefined)
    setForce(false)
    setDirty(false)
  }
  function editItem(item: CatalogItem) {
    setDirty(true)
    setProposed(items => items?.map(current => current.itemId === item.itemId ? item : current))
  }
  const completed = personal.find(entry => entry.draftId === draft?.draftId)?.orderId
  return <Card title="Личные черновики ПЗ">
    <button className="secondary" disabled={busy} onClick={() => {
      useDraft({ draftId: crypto.randomUUID(), revision: 0, spec: { title: '', description: '' } })
      pending.current = undefined
    }}>Новый черновик</button>
    <ul className="records">{personal.map(entry => <li key={entry.draftId}>
      <button className="secondary" disabled={busy} onClick={() => void run(async () => {
        useDraft(await request<Draft>(route(entry.draftId)))
        pending.current = undefined
      })}>{entry.title || 'Без названия'}{entry.orderId ? ' · Направлен' : ''}</button>
    </li>)}</ul>
    <form onSubmit={submit(async data => {
      const id = String(data.get('draftId')).trim().toLowerCase()
      useDraft(await request<Draft>(route(id)))
      pending.current = undefined
    })}>
      <label>UUID черновика<input name="draftId" required spellCheck={false} autoCapitalize="none" /></label>
      <button disabled={busy}>Открыть</button>
    </form>
    {draft && <form key={draft.draftId + ':' + draft.revision} className="inline-form" onChange={() => setDirty(true)} onSubmit={submit(async data => {
      const spec = { ...draft.spec, title: String(data.get('title')), description: String(data.get('description')),
        orderPlan: planning, proposedItems: proposed?.map(item => ({ ...item, sku: item.sku.trim(), name: item.name.trim(), unit: item.unit.trim() })),
      }
      const body = { baseRevision: draft.revision, spec }
      const fingerprint = JSON.stringify(body)
      if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, key: crypto.randomUUID() }
      useDraft(await request<Draft>(route(draft.draftId), {
        method: 'PUT', body, csrf, idempotencyKey: pending.current.key,
      }))
      pending.current = undefined
      await syncPersonal()
    }, 'Черновик подтверждён сервером')}>
      <p className="muted">{dirty ? 'Есть несохранённые изменения' : draft.revision ? 'Подтверждённая ревизия ' + draft.revision : 'Новый черновик'}</p>
      <label>Название<input name="title" maxLength={160} defaultValue={draft.spec.title} /></label>
      <label>Описание<textarea name="description" maxLength={4000} defaultValue={draft.spec.description} /></label>
      {proposed?.map(item => <fieldset key={item.itemId} disabled={busy}>
        <legend>Приватная позиция</legend>
        <label>Артикул<input required maxLength={80} value={item.sku} onChange={event => editItem({ ...item, sku: event.target.value })} /></label>
        <label>Наименование<input required maxLength={160} value={item.name} onChange={event => editItem({ ...item, name: event.target.value })} /></label>
        <label>Тип<select value={item.kind} onChange={event => editItem({ ...item, kind: event.target.value as CatalogItem['kind'] })}>
          {Object.entries(itemKinds).map(([kind, label]) => <option value={kind} key={kind}>{label}</option>)}
        </select></label>
        <label>Единица учёта<input required maxLength={32} value={item.unit} onChange={event => editItem({ ...item, unit: event.target.value })} /></label>
        <button type="button" className="secondary" onClick={() => { setDirty(true); setProposed(proposed.filter(entry => entry.itemId !== item.itemId)) }}>Убрать позицию</button>
      </fieldset>)}
      {(proposed?.length ?? 0) < 16 && <button type="button" className="secondary" disabled={busy} onClick={() => {
        const itemId = crypto.randomUUID()
        setDirty(true)
        setProposed([...(proposed ?? []), { itemId, sku: 'PZ-' + itemId, name: '', unit: '', kind: 'finished' }])
      }}>Добавить приватную позицию</button>}
      {references && <OrderPlanFields plan={planning ?? {}} update={plan => { setPlanning(plan); setDirty(true) }}
        references={references} proposed={proposed} editableSource chief />}
      <button disabled={busy}>Сохранить черновик</button>
    </form>}
    {completed && <p>Направлен в ПЗ <button className="secondary" onClick={openOrders}>Открыть список ПЗ</button></p>}
    {draft && draft.revision > 0 && !completed && <>
      <button className="secondary" disabled={busy || dirty} onClick={() => void run(async () => {
        setProposal(undefined)
        const checked = await request<{ routeBlockers: string[]; suspensionProposal?: Proposal }>(ordersPath + '/validate', { method: 'POST', csrf,
          body: { draftId: draft.draftId, draftRevision: draft.revision } })
        setProposal(checked.suspensionProposal)
        setValidation(checked.routeBlockers.join('. ') || 'План прошёл проверку полноты.')
      })}>Проверить полноту</button>
      {!dirty && validation && <p role="status">{validation}</p>}
      {!dirty && proposal && <fieldset disabled={busy}>
        <legend>Суспензия для замеса · без резерва</legend>
        <p>Стадии по требованиям · {proposal.stages.join(' · ')}</p>
        {proposal.choices.map(row => <button type="button" className="secondary" key={row.positionId} onClick={() => {
          const { positionId, quantity, unit } = row
          setPlanning({ ...planning, route: { ...planning?.route, selections: [{ positionId, quantity, unit }] } })
          setDirty(true)
        }}>Выбрать {row.quantity} {row.unit} · {row.name} · партия {row.lotNumber} · {row.packageCode} · {row.workshopCode} / {row.locationCode} · свободно {row.availableQuantity} {row.unit}</button>)}
      </fieldset>}
      <form className="inline-form" onSubmit={submit(async data => {
        const mode = data.get('mode') || (force ? 'force_approve' : 'submit')
        const body = { draftId: draft.draftId, draftRevision: draft.revision, action: mode, reason: data.get('reason') ?? undefined }
        const fingerprint = JSON.stringify(body)
        if (submission.current?.fingerprint !== fingerprint) submission.current = { fingerprint, key: crypto.randomUUID(), orderId: crypto.randomUUID() }
        const { key, orderId } = submission.current
        await request(ordersPath, { method: 'POST', body: { ...body, orderId }, csrf, idempotencyKey: key })
        await syncPersonal()
        openOrders()
      }, 'ПЗ подтверждено сервером')}>
        {!force && <button name="mode" value="submit" disabled={busy || dirty}>Направить технологу</button>}
        {!force && <button type="button" className="secondary" disabled={busy || dirty} onClick={() => setForce(true)}>Форсировать</button>}
        {force && <>
          <label>Причина форсирования<textarea required name="reason" maxLength={500} /></label>
          <button name="mode" value="force_approve" disabled={busy || dirty}>Подтвердить форсирование</button>
          <button type="button" className="secondary" onClick={() => setForce(false)}>Закрыть</button>
        </>}
      </form>
    </>}
  </Card>
}

function WarehouseMaterialRequests({ snapshot, items, csrf }: { snapshot: Inventory; items: CatalogItem[]; csrf: string }) {
  const [rows, setRows] = useState<WarehouseMaterialRequest[]>()
  const [error, setError] = useState(false)

  useEffect(() => {
    const load = new AbortController()
    setRows(undefined)
    setError(false)
    void request<WarehouseMaterialRequest[]>('/inventory/material-requests', { signal: load.signal }).then(next => {
      if (!load.signal.aborted) setRows(next)
    }).catch(() => {
      if (!load.signal.aborted) setError(true)
    })
    return () => load.abort()
  }, [snapshot])

  return <Card title="Запросы материалов">
    {error && <p role="alert">Запросы материалов не удалось загрузить.</p>}
    {!error && !rows && <p role="status">Загрузка запросов…</p>}
    {rows?.length === 0 && <p>Запросов материалов пока нет.</p>}
    {rows && rows.length > 0 && <ul className="records">{rows.map(row => <li key={row.operationId}>
      <WarehouseRequestDetails row={row} items={items} csrf={csrf} />
    </li>)}</ul>}
  </Card>
}

function WarehouseRequestDetails({ row, items, csrf }: { row: WarehouseMaterialRequest; items: CatalogItem[]; csrf: string }) {
  const active = useRef<AbortController | null>(null)
  const details = useRef<HTMLDetailsElement>(null)
  const sending = useRef<AbortController | null>(null)
  const readingReceipts = useRef<AbortController | null>(null)
  const retry = useRef<{ key: string; selection: string } | undefined>(undefined)
  const [packages, setPackages] = useState<WarehousePackageOption[]>()
  const [selected, setSelected] = useState<string[]>([])
  const [verified, setVerified] = useState(false)
  const [dispatching, setDispatching] = useState(false)
  const [receipts, setReceipts] = useState<WarehouseDispatchReceipt[]>([])
  const [receiptError, setReceiptError] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => () => {
    active.current?.abort()
    sending.current?.abort()
    readingReceipts.current?.abort()
  }, [])

  function mergeReceipts(incoming: WarehouseDispatchReceipt[]) {
    setReceipts(previous => {
      const byId = new Map(previous.map(receipt => [receipt.transfers[0].transferId, receipt]))
      for (const receipt of incoming) byId.set(receipt.transfers[0].transferId, receipt)
      return [...byId.values()]
    })
  }

  async function readReceipts() {
    if (!details.current?.open) return
    readingReceipts.current?.abort()
    const load = new AbortController()
    readingReceipts.current = load
    setReceiptError('')
    try {
      const response = await request<{ receipts: WarehouseDispatchReceipt[] }>(
        '/inventory/material-requests/' + row.operationId + '/dispatches', { csrf, signal: load.signal },
      )
      if (readingReceipts.current === load && details.current?.open && !load.signal.aborted) mergeReceipts(response.receipts)
    } catch {
      if (readingReceipts.current === load && details.current?.open && !load.signal.aborted) {
        setReceipts([])
        setReceiptError('Не удалось прочитать квитанции отправки.')
      }
    } finally {
      if (readingReceipts.current === load) readingReceipts.current = null
    }
  }

  function resetSuggestion() {
    active.current?.abort()
    active.current = null
    setPackages(undefined)
    setSelected([])
    setVerified(false)
    setBusy(false)
    setError('')
    readingReceipts.current?.abort()
    readingReceipts.current = null
    setReceipts([])
    setReceiptError('')
  }

  function selectPackage(id: string, checked: boolean) {
    setSelected(previous => checked ? [...previous, id] : previous.filter(value => value !== id))
    setVerified(false)
    setError('')
  }

  async function readPackageOptions(recheck: boolean) {
    if (!details.current?.open || active.current || sending.current) return
    const load = new AbortController()
    active.current = load
    setBusy(true)
    setError('')
    setVerified(false)
    if (!recheck) {
      setPackages(undefined)
      setSelected([])
    }
    try {
      const response = await request<{ packages: WarehousePackageOption[] }>(
        '/inventory/material-requests/' + row.operationId + '/package-options', { signal: load.signal },
      )
      if (active.current !== load || !details.current?.open || load.signal.aborted) return
      setPackages(response.packages)
      if (recheck) {
        const available = new Set(response.packages.map(option => option.handlingUnitId))
        const stillAvailable = selected.filter(id => available.has(id))
        setSelected(stillAvailable)
        if (stillAvailable.length === selected.length) setVerified(true)
        else setError('Некоторые выбранные упаковки больше недоступны. Проверьте обновлённый список.')
      }
    } catch (problem) {
      if (active.current === load && details.current?.open && !load.signal.aborted) {
        setError(problem instanceof Error ? problem.message : 'Не удалось подобрать упаковки')
      }
    } finally {
      if (active.current === load) {
        active.current = null
        if (!load.signal.aborted) setBusy(false)
      }
    }
  }

  async function confirmDispatch() {
    if (!details.current?.open || active.current || sending.current || selected.length === 0) return
    const handlingUnitIds = [...selected].sort()
    const selection = handlingUnitIds.join(',')
    if (retry.current?.selection !== selection) retry.current = { key: crypto.randomUUID(), selection }
    const load = new AbortController()
    sending.current = load
    setDispatching(true)
    setError('')
    try {
      const receipt = await request<WarehouseDispatchReceipt>(
        '/inventory/material-requests/' + row.operationId + '/dispatches', {
          method: 'POST', csrf, idempotencyKey: retry.current.key, body: { handlingUnitIds }, signal: load.signal,
        },
      )
      if (load.signal.aborted) return
      if (details.current?.open) mergeReceipts([receipt])
      setPackages(previous => previous?.filter(option => !handlingUnitIds.includes(option.handlingUnitId)))
      setSelected([])
      setVerified(false)
      retry.current = undefined
    } catch (problem) {
      if (!load.signal.aborted) {
        setVerified(false)
        if (!(problem instanceof RequestError) || problem.status >= 500) {
          setError('Ответ об отправке не получен. Проверьте квитанции отправки.')
          void readReceipts()
        } else setError(problem.message)
      }
    } finally {
      sending.current = null
      if (!load.signal.aborted) setDispatching(false)
    }
  }

  return <details ref={details} onToggle={event => {
    if (event.currentTarget.open) void readReceipts()
    else resetSuggestion()
  }}>
    <summary onClick={() => { if (details.current?.open) resetSuggestion() }}>
      <strong>ПЗ №{row.orderNumber} · {row.workshopCode}</strong>
    </summary>
    <p className="muted"><time dateTime={row.at}>{new Date(row.at).toLocaleString('ru-RU')}</time></p>
    <ul>{row.materials.map(material => {
      const options = packages?.filter(option => option.itemId === material.itemId)
      return <li key={material.itemId}>
        {items.find(item => item.itemId === material.itemId)?.name ?? material.itemId} · {material.quantity} {material.unit}
        {options?.length === 0 && <p>Доступных целых упаковок на складе нет.</p>}
        {options && options.length > 0 && <ul>{options.map(option => <li key={option.handlingUnitId}>
          <label className="checkbox">
            <input type="checkbox" checked={selected.includes(option.handlingUnitId)} disabled={busy || dispatching}
              onChange={event => selectPackage(option.handlingUnitId, event.target.checked)} />
            {option.packageCode} · партия {option.lotNumber} · {option.locationCode} · {option.quantity} {option.unit}
          </label>
        </li>)}</ul>}
      </li>
    })}</ul>
    {!dispatching && <button type="button" className="secondary" disabled={busy}
      onClick={() => void readPackageOptions(false)}>Подобрать упаковки</button>}
    {packages && packages.length > 0 && <>
      <button type="button" className="secondary" disabled={busy || dispatching || selected.length === 0}
        onClick={() => void readPackageOptions(true)}>Проверить доступность</button>
      <button type="button" disabled={busy || dispatching || selected.length === 0} onClick={() => void confirmDispatch()}>
        Подтвердить отправку
      </button>
    </>}
    {dispatching && <p role="status">Подтверждение отправки…</p>}
    {receipts.map(receipt => <p key={receipt.transfers[0].transferId} role="status">
      Отправлено на участок {receipt.destinationWorkshopCode}: {receipt.transfers.map(transfer => transfer.packageCode).join(', ')}.
    </p>)}
    {busy && <p role="status">{selected.length ? 'Проверка доступности…' : 'Подбор упаковок…'}</p>}
    {verified && <p role="status">Проверена доступность выбранных упаковок.</p>}
    {error && <p role="alert">{error}</p>}
    {receiptError && <p role="alert">{receiptError}</p>}
  </details>
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return <section className="card"><h1>{title}</h1>{children}</section>
}

function RoleField({ current }: { current: Role }) {
  return <label>Роль<select name="role" aria-label="Роль" defaultValue={current} required>
    {employeeRoles.map(([role, label]) => <option key={role} value={role}>{label}</option>)}
  </select></label>
}

function WorkshopFields({ workshops, selected }: { workshops: Workshop[]; selected: string[] }) {
  return <fieldset><legend>Разрешённые участки</legend>
    {workshops.map(({ workshopId, code }) => <label key={workshopId} className="checkbox">
      <input type="checkbox" name="workshopIds" value={workshopId} defaultChecked={selected.includes(workshopId)} />{code}
    </label>)}
  </fieldset>
}

function TemporaryPassword() {
  return <label>Временный пароль<input name="temporaryPassword" type="password" minLength={12} maxLength={128} required autoComplete="new-password" /><small>От 12 до 128 символов</small></label>
}

createRoot(document.getElementById('root')!).render(<App />)
