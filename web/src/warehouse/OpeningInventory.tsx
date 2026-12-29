import { useLayoutEffect, useRef, useState } from 'react'
import { request, RequestError } from '../api'
import { PackageFields, total } from './Packaging'
import { qualityReasons } from './IncomingQuality'
import type { CatalogItem, Inventory } from '../warehouse-model'

type Lookups = { items: CatalogItem[]; locations: Inventory['locations'] }
type Act = { actNumber: string; rows: {
  rowNumber: number; itemId: string; unit: string; locationId: string; manufacturer: string; lotNumber: string
  manufacturedOn: string; originalExpiresAt: string; quality: string
  packaging: { code: string; kind: string; quantity: string }[]
}[] }
type Receipt = { stageId: string; confirmationId: string | null }
type Stage = Receipt & { authorId: string; act: Act }
type Attempt = { key: string; body: Act | { stageId: string } }
const path = '/inventory/opening'
const id = () => crypto.randomUUID()

function ActRow({ prefix, items, locations }: Lookups & { prefix: string }) {
  const [packages, setPackages] = useState<string[]>([id()])
  const [item, select] = useState('')
  return <>
    <div className="quality-fields">
      <label>Строка акта<input name={prefix + 'row'} type="number" min="1" max="2147483647" required /></label>
      <label>Материал<select name={prefix + 'item'} required value={item} onChange={e => select(e.target.value)}>
        <option value="">Выберите материал</option>
        {items.map(i => <option key={i.itemId} value={i.itemId}>{i.sku} · {i.name} · {i.unit}</option>)}
      </select></label>
      <label>Место хранения<select name={prefix + 'location'} required>
        <option value="">Выберите место</option>
        {locations.map(l => <option key={l.locationId} value={l.locationId}>{l.code}</option>)}
      </select></label>
      <label>Производитель<input name={prefix + 'manufacturer'} required maxLength={160} /></label>
      <label>Номер партии<input name={prefix + 'lot'} required maxLength={120} /></label>
      <label>Изготовлено<input type="date" name={prefix + 'date'} required /></label>
      <label>Срок годности до (UTC)<input type="datetime-local" step="1" name={prefix + 'expiry'} required /></label>
      <label>Состояние по акту<select name={prefix + 'quality'} required>
        <option value="">Выберите состояние</option>
        <option value="blocked">Заблокировано</option>
        <option value="unverified">Допуск не подтверждён</option>
      </select></label>
    </div>
    {packages.map(key => <input type="hidden" key={key} name={prefix + 'pack'} value={key} />)}
    <PackageFields packages={packages} setPackages={setPackages} unit={items.find(i => i.itemId === item)?.unit} />
  </>
}

function ActForm({ items, locations, review }: Lookups & { review: (act: Act) => void }) {
  const [rows, change] = useState([id()])
  const [error, report] = useState('')
  const materials = items.filter(i => i.kind === 'raw' || i.kind === 'material')
  if (!materials.length || !locations.length) return <p>Для ввода нужны материалы и доступные места хранения склада.</p>
  return <form onSubmit={event => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    function field(name: string) {
      const value = String(data.get(name) ?? '').trim()
      if (!value) throw Error('Заполните все поля акта.')
      return value
    }
    try {
      const act = { actNumber: field('actNumber'), rows: rows.map(prefix => {
        const item = materials.find(i => i.itemId === field(prefix + 'item'))!
        const packaging = data.getAll(prefix + 'pack').map(key => ({
          code: field(key + '.code'), kind: field(key + '.kind'), quantity: field(key + '.quantity').replace(',', '.'),
        }))
        total(packaging.map(p => p.quantity))
        return { rowNumber: Number(field(prefix + 'row')), itemId: item.itemId, unit: item.unit,
          locationId: field(prefix + 'location'), lotNumber: field(prefix + 'lot'), manufacturer: field(prefix + 'manufacturer'),
          manufacturedOn: field(prefix + 'date'), originalExpiresAt: new Date(field(prefix + 'expiry') + 'Z').toISOString(),
          quality: field(prefix + 'quality'), packaging }
      }) }
      report('')
      review(act)
    } catch (problem) { report((problem as Error).message) }
  }}>
    <label>Номер акта<input name="actNumber" required maxLength={120} /></label>
    {rows.map((key, index) => <fieldset key={key}>
      <legend>Партия {index + 1}</legend>
      <ActRow prefix={key} items={materials} locations={locations} />
      {rows.length > 1 && <button className="secondary" type="button" onClick={() => change(rows.filter(k => k !== key))}>Убрать строку</button>}
    </fieldset>)}
    {rows.length < 100 && <button className="secondary" type="button" onClick={() => change([...rows, id()])}>Добавить строку</button>}
    {error && <p role="alert">{error}</p>}
    <button>Сверить акт</button>
  </form>
}

function Summary({ act, items, locations }: Lookups & { act: Act }) {
  return <>
    <h3>Акт № {act.actNumber} · строк {act.rows.length}</h3>
    <ul className="records">{act.rows.map((row, index) => {
      const item = items.find(i => i.itemId === row.itemId)
      return <li key={index}>
        <strong>Строка {row.rowNumber} · {item?.sku} {item?.name} · {total(row.packaging.map(p => p.quantity))} {row.unit} под ограничением</strong>
        <p>Материал {row.itemId} · место {locations.find(l => l.locationId === row.locationId)?.code} {row.locationId}</p>
        <p>Производитель {row.manufacturer} · партия {row.lotNumber} · изготовлено {row.manufacturedOn} · срок до {row.originalExpiresAt}</p>
        {row.packaging.map((p, i) => <p key={i}>{p.code} · {p.kind} · {p.quantity} {row.unit}</p>)}
        <span className="badge warning">{qualityReasons['opening_' + row.quality]}</span>
      </li>
    })}</ul>
    <p>После подтверждения вся сумма по каждой строке заблокирована. Доступно для выдачи 0. Допуск ОТК не оформляется.</p>
  </>
}

export function OpeningInventory({ chief, csrf, refresh, ...lookups }: Lookups & {
  chief: boolean; csrf: string; refresh: () => void
}) {
  const [revision, reload] = useState(0)
  const [receipt, show] = useState<Stage | Receipt | null>()
  const [editing, edit] = useState(false)
  const [preview, review] = useState<Act>()
  const [pending, save] = useState<Attempt>()
  const [message, report] = useState('')
  const [busy, lock] = useState(false)
  const lifetime = useRef<AbortSignal>(undefined)
  const storage = useRef('')

  useLayoutEffect(() => {
    if (!revision) return
    const controller = new AbortController()
    const signal = controller.signal
    lifetime.current = signal
    const channel = new BroadcastChannel('mf-session-changed')
    function clear() {
      controller.abort()
      show(undefined)
      review(undefined)
      save(undefined)
      lock(false)
      report('Заново проверьте статус акта и полномочия.')
    }
    channel.onmessage = () => {
      edit(false)
      clear()
    }
    window.addEventListener('pagehide', clear)
    window.addEventListener('offline', clear)
    function hide() {
      if (document.hidden) clear()
    }
    document.addEventListener('visibilitychange', hide)
    async function read() {
      show(undefined)
      review(undefined)
      save(undefined)
      report('')
      lock(true)
      try {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(csrf))
        const data = await request<Stage | Receipt>(chief ? path : path + '/receipt', {
          csrf, cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        }).catch(error => {
          if (error instanceof RequestError && error.status === 404) return null
          throw error
        })
        if (signal.aborted) return
        storage.current = 'opening:' + Array.from(new Uint8Array(digest)).join('-')
        const saved = sessionStorage.getItem(storage.current)
        if (saved) save(JSON.parse(saved))
        edit(!chief && !data && !saved)
        show(data)
      } catch {
        if (!signal.aborted) report('Не удалось проверить акт. Проверьте подключение и права доступа.')
      } finally { if (!signal.aborted) lock(false) }
    }
    void read()
    return () => {
      controller.abort()
      channel.close()
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('offline', clear)
      document.removeEventListener('visibilitychange', hide)
    }
  }, [csrf, chief, revision])

  async function send(command: Attempt) {
    const signal = lifetime.current
    if (!signal || signal.aborted || busy) return
    lock(true)
    report('')
    try {
      try {
        sessionStorage.setItem(storage.current, JSON.stringify(command))
      } catch {
        report('Не удалось сохранить запрос в этой вкладке. Отправка отменена.')
        return
      }
      const result = await request<Partial<Receipt>>(chief ? path + '/confirm' : path, {
        method: 'POST', csrf, body: command.body, idempotencyKey: command.key,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      })
      if (signal.aborted) return
      if (!(chief ? result.confirmationId : result.stageId)) throw Error()
      sessionStorage.removeItem(storage.current)
      reload(n => n + 1)
      if (chief) refresh()
    } catch (problem) {
      if (signal.aborted) return
      if (problem instanceof RequestError && [401, 403].includes(problem.status)) {
        if (!pending) sessionStorage.removeItem(storage.current)
        show(undefined)
        report(problem.message + '. Проверьте сессию и статус акта.')
      } else if (problem instanceof RequestError && [400, 409, 413].includes(problem.status) && !pending) {
        sessionStorage.removeItem(storage.current)
        save(undefined)
        report(problem.message)
        if (chief) show(undefined)
      } else {
        save(command)
        report('Нет квитанции запроса. Проверьте статус или повторите только исходный запрос.')
      }
    } finally { if (!signal.aborted) lock(false) }
  }

  const act = receipt && 'act' in receipt ? receipt.act : pending && 'actNumber' in pending.body ? pending.body : preview
  return <section className="card opening">
    <div className="section-bar"><h2>Начальная инвентаризация</h2>
      <button className="secondary" disabled={busy} onClick={() => {
        reload(n => n + 1)
        if (revision) refresh()
      }}>
        {revision ? 'Обновить статус акта' : 'Проверить статус акта'}
      </button>
    </div>
    {message && <p role="alert">{message}</p>}
    {receipt === null && chief && <p>Акта для подтверждения пока нет.</p>}
    {receipt && <>
      <p>Идентификатор акта · {receipt.stageId}</p>
      {'authorId' in receipt && <p>Автор · {receipt.authorId}</p>}
      <p role="status">{receipt.confirmationId ? 'Подтверждено с блокировкой · ' + receipt.confirmationId :
        chief && (busy || pending) ? 'Результат подтверждения неизвестен. Обновите статус акта.' :
        'На момент проверки акт ожидает подтверждения начальника.'}</p>
    </>}
    {editing && <div hidden={receipt !== null || !!preview || !!pending}>
      <p>Внесите все партии одним актом до начала учёта. До отправки ввод хранится только на этой странице. Одна строка на партию, количество по каждой упаковке.</p>
      <ActForm {...lookups} review={review} />
    </div>}
    {pending && !chief && <p>Ниже приведён локальный запрос. Сверьте его с оригиналом у начальника.</p>}
    {receipt !== undefined && act && <Summary act={act} {...lookups} />}
    {receipt !== undefined && pending ? <>
      <p>Исходный запрос сохранён без ответа. Повтор использует прежний ключ.</p>
      {('stageId' in pending.body ? chief && pending.body.stageId === receipt?.stageId : !chief) &&
        <button disabled={busy} onClick={() => void send(pending)}>Повторить исходный запрос</button>}
    </> : receipt === null && preview ? <>
      <p className="badge warning">Допускается один полный акт. После отправки изменить или дополнить его нельзя.
        Остатки появятся только после подтверждения начальником.</p>
      <div className="actions">
        <button disabled={busy} className="secondary" onClick={() => review(undefined)}>Вернуться к вводу</button>
        <button disabled={busy} onClick={() => void send({ key: id(), body: preview })}>Передать неизменяемый акт</button>
      </div>
    </> : chief && receipt && 'act' in receipt && !receipt.confirmationId &&
      <button disabled={busy} onClick={() => void send({ key: id(), body: { stageId: receipt.stageId } })}>
        Подтвердить остатки с блокировкой
      </button>}
  </section>
}
