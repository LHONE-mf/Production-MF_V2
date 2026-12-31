import { PackageFields, total } from './Packaging'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { CatalogItem, Inventory } from '../warehouse-model'
import { Originals } from '../Originals'
import type { Original } from '../Originals'

export const qualityReasons: Record<string, string> = {
  opening_blocked: 'Начальный остаток заблокирован',
  opening_unverified: 'Допуск начального остатка не подтверждён',
  production_pending: 'Ожидает ОТК после выпуска',
  production_negative: 'Отрицательное заключение ОТК после выпуска',
  incoming_negative: 'Отрицательное заключение ОТК',
  incoming_pending: 'Ожидает акта входного ОТК',
  incoming_time_review: 'ОТК уточняет время поступления',
  incoming_legacy_review: 'ОТК уточняет ранее установленную блокировку',
  expired: 'Срок годности истёк',
  output_damage: 'Выпуск изолирован из-за повреждения',
  isolation: 'Партия изолирована',
}

type Submit = (action: (data: FormData, form: HTMLFormElement) => Promise<unknown>, success?: string) =>
  (event: FormEvent<HTMLFormElement>) => void
type Write = <T>(path: string, body: object, key: string) => Promise<T>
type Read = <T>(path: string) => Promise<T>
type Criterion = { field: string; unit: string; criterion: string; method: string }
type Version = { versionId: string; revision: number; required: boolean; criteria: Criterion[]; program: string; effectiveAt: string; authorId: string; reason: string }
type QualityCase = {
  caseId: string; lotId: string; itemId: string; lotNumber: string; sku: string; name: string; state: string; kind: string;
  receivedAt?: string; reportedArrivedAt?: string; reviewReason?: string; resolvedArrivedAt?: string;
  versionId?: string; revision?: number; criteria: Criterion[] | null; program?: string; attempt: number;
  reports?: { reportId: string; number: string; inspectedOn: string; versionId: string; authorId: string; program: string;
    observations: { field: string; value?: string; observedAt: string }[]; results: { field: string; result: string; note?: string }[];
    conclusion: 'positive' | 'negative' | null; reason: string | null; observationNote: string; fileIds: string[] }[];
}
const states: Record<string, string> = {
  review: 'Разбор', pending: 'Ожидает акта', positive: 'Годна по входному контролю', negative: 'Отрицательное заключение',
  not_required: 'Акт не требуется', awaiting_decision: 'Ожидает заключения по повторному контролю',
}
const results: Record<string, string> = {
  conforms: 'Соответствует', does_not_conform: 'Не соответствует', not_evaluated: 'Не оценено',
}
const value = (form: FormData, key: string) => String(form.get(key) ?? '').trim()
const iso = (date: string) => new Date(date).toISOString()
const today = () => new Date().toISOString().slice(0, 10)
const damagePath = '/inventory/received-damage'
type Damage = {
  sourceId: string; positionId: string; locationId: string; package: string; location: string; quantity: string
  unit: string; reason: string; author: string; occurredAt: string; writeoffId: string | null
  writeoffReason: string | null; writtenAt: string | null; approver: string | null
}
const base = '/incoming-quality'
const id = () => crypto.randomUUID()
const newField = () => ({ id: id(), field: '', unit: '', criterion: '', method: '' })

export function ReceiptForm({ items, locations, busy, submit, write }: {
  items: CatalogItem[]; locations: Inventory['locations']; busy: boolean; submit: Submit; write: (body: object, key: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false)
  const [packages, setPackages] = useState<string[]>([id()])
  const [facts, setFacts] = useState<string[]>([])
  const [item, setItem] = useState('')
  const selectedItem = item || (items.length === 1 ? items[0].itemId : '')
  const attempt = useRef<{ key: string; positionId: string; lotId: string; input: string }>(null)
  if (!open) return <button disabled={busy || !items.length || !locations.length} onClick={() => setOpen(true)}>Оформить поступление</button>
  return <section className="card">
    <h2>Поступление</h2>
    <form onSubmit={submit(async data => {
      const packaging = packages.map(handlingUnitId => ({ handlingUnitId, code: value(data, handlingUnitId + '.code'),
        kind: value(data, handlingUnitId + '.kind'), quantity: value(data, handlingUnitId + '.quantity').replace(',', '.') }))
      const arrived = value(data, 'arrivedAt')
      const expiry = value(data, 'expires')
      const supplierCharacteristics = facts.map(key => ({ name: value(data, key + '.name'),
        unit: value(data, key + '.unit') || undefined, value: value(data, key + '.value') || undefined }))
      const dataBody = { itemId: selectedItem, locationId: value(data, 'locationId'), lotNumber: value(data, 'lotNumber'),
        supplier: value(data, 'supplier'), supplierLot: value(data, 'supplierLot') || undefined, manufacturer: value(data, 'manufacturer') || undefined,
        manufacturedOn: value(data, 'manufacturedOn') || undefined,
        originalExpiresAt: expiry ? new Date(Date.parse(expiry) + 86400000).toISOString() : undefined,
        arrivedAt: arrived ? iso(arrived) : undefined, packaging, quantity: total(packaging.map(row => row.quantity)),
        supplierCharacteristics: supplierCharacteristics.length ? supplierCharacteristics : undefined }
      const fingerprint = JSON.stringify(dataBody)
      if (!attempt.current || attempt.current.input !== fingerprint) {
        attempt.current = { key: id(), positionId: id(), lotId: id(), input: fingerprint }
      }
      const { key, positionId, lotId } = attempt.current
      await write({ ...dataBody, positionId, lotId }, key)
      attempt.current = null
      setPackages([id()])
      setFacts([])
      setOpen(false)
    }, 'Поступление подтверждено сервером')}>
      <div className="quality-fields">
        <label>Материал<select required value={selectedItem} onChange={e => setItem(e.target.value)}>
          <option value="">Выберите материал</option>
          {items.map(row => <option value={row.itemId} key={row.itemId}>{row.sku} · {row.name}</option>)}
        </select></label>
        <label>Место хранения<select required name="locationId" defaultValue={locations.length === 1 ? locations[0].locationId : ''}>
          <option value="">Выберите место</option>
          {locations.map(row => <option value={row.locationId} key={row.locationId}>{row.code}</option>)}
        </select></label>
        <label>Номер партии производителя<input name="lotNumber" required maxLength={120} /></label>
        <label>Поставщик<input name="supplier" required maxLength={160} /></label>
        <label>Номер в документах поставщика<input name="supplierLot" maxLength={120} /></label>
        <label>Производитель, если отличается<input name="manufacturer" maxLength={160} /></label>
        <label>Изготовлено<input name="manufacturedOn" type="date" /></label>
        <label>Годен до включительно<input name="expires" type="date" /></label>
        <label>Дата и время предыдущего прихода<input name="arrivedAt" type="datetime-local" />
          <small>Для текущего прихода оставьте поле пустым.</small></label>
      </div>
      <PackageFields packages={packages} setPackages={setPackages} unit={items.find(row => row.itemId === selectedItem)?.unit} />
      {facts.map(key => <fieldset className="quality-fields" key={key}><legend>Характеристика поставщика</legend>
        <label>Название<input name={key + '.name'} required maxLength={120} /></label>
        <label>Значение<input name={key + '.value'} maxLength={400} /></label>
        <label>Единица<input name={key + '.unit'} maxLength={40} /></label>
        <button type="button" className="secondary" onClick={() => setFacts(rows => rows.filter(row => row !== key))}>Убрать характеристику</button>
      </fieldset>)}
      {facts.length < 40 && <button type="button" className="secondary" onClick={() => setFacts(rows => [...rows, id()])}>
        Добавить характеристику поставщика</button>}
      <p>Обязательность входного контроля определяет сервер.</p>
      <div className="actions"><button disabled={busy}>Сохранить поступление</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => setOpen(false)}>Закрыть</button></div>
    </form>
  </section>
}

export function IncomingQuality({ isQa, busy, read, write, send, run, submit, items, positions }: {
  isQa: boolean; busy: boolean; read: Read; write: Write;
  send: <T>(method: 'PUT' | 'POST', path: string, body?: object) => Promise<T>; run: (action: () => Promise<unknown>) => Promise<void>;
  submit: Submit; items: CatalogItem[]; positions: Inventory['positions'];
}) {
  const [files, setFiles] = useState<Original[]>([])
  const [damage, setDamage] = useState<Damage[]>()
  async function loadDamage() {
    setDamage(await read<Damage[]>(damagePath))
  }
  const [queue, setQueue] = useState<QualityCase[]>([])
  const [lot, setLot] = useState('')
  const [entry, setEntry] = useState<QualityCase>()
  const [versions, setVersions] = useState<Version[]>([])
  const [itemId, setItemId] = useState('')
  const [required, setRequired] = useState(true)
  const [fields, setFields] = useState([newField()])
  const [program, setProgram] = useState('')
  const retries = useRef(new Map<string, { payload: string; key: string }>())
  const lots = [...new Map(positions.map(row => [row.lotId, row])).values()]
  const materials = items.filter(row => row.kind === 'raw' || row.kind === 'material')
  const latest = versions[0]

  async function loadQueue(lotId = lot) {
    setQueue((await read<{ cases: QualityCase[] }>(base + '/cases' + (lotId ? '?lotId=' + lotId : ''))).cases)
  }

  async function selectCase(caseId: string) {
    const next = await read<QualityCase>(base + '/cases/' + caseId)
    setEntry(next)
    setFiles([])
    if (isQa && next.kind === 'legacy') await selectItem(next.itemId)
  }

  async function selectItem(next: string) {
    setItemId(next)
    const history = next ? (await read<{ versions: Version[] }>(base + '/items/' + next + '/versions')).versions : []
    setVersions(history)
    setFields(history[0]?.required ? history[0].criteria.map(row => ({ ...row, id: id() })) : [newField()])
    setProgram(history[0]?.program ?? '')
    setRequired(true)
  }

  async function mutate(path: string, body: object, after: () => Promise<unknown>) {
    const payload = JSON.stringify(body)
    const previous = retries.current.get(path)
    const key = previous?.payload === payload ? previous.key : id()
    retries.current.set(path, { payload, key })
    await write(path, body, key)
    retries.current.delete(path)
    await after()
  }

  useEffect(() => { void run(() => loadQueue('')) }, [])

  return <>
    <section className="card">
      <h2>Повреждения и журнал списаний</h2>
      <button disabled={busy} onClick={() => void run(loadDamage)}>Обновить повреждения</button>
      {damage?.length === 0 && <p>Повреждений нет.</p>}
      {damage?.map(row => <article key={row.sourceId}>
        <h3>{row.package} · {row.location} · {row.quantity} {row.unit}</h3>
        <p>{row.reason} · {row.occurredAt} · автор {row.author}</p>
        <p>Изоляция {row.sourceId}</p>
        {row.writeoffId ? <p>Списано · {row.writeoffReason} · {row.writtenAt} · {row.approver} · {row.writeoffId}</p>
          : <form onSubmit={submit(async data => {
            const { positionId, locationId, sourceId, quantity } = row
            await mutate(damagePath + '/writeoff', { positionId, locationId, sourceId, quantity, reason: value(data, 'reason') }, loadDamage)
          })}>
            <label>Основание списания<input required name="reason" maxLength={400} disabled={busy}/></label>
            <button disabled={busy}>Утвердить списание {row.quantity} {row.unit}</button>
          </form>}
      </article>)}
    </section>
    <section className="card">
      <h2>Партии входного контроля</h2>
      <div className="quality-fields">
        <label>Партия<select value={lot} disabled={busy} onChange={e => {
          const choice = e.target.value
          setLot(choice)
          setEntry(undefined)
          void run(() => loadQueue(choice))
        }}><option value="">Очередь контроля</option>
          {lots.map(row => <option key={row.lotId} value={row.lotId}>{row.sku} · {row.lotNumber}</option>)}
        </select></label>
        <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => loadQueue())}>Обновить очередь</button>
      </div>
      <div className="quality-table"><table>
        <thead><tr><th scope="col">Материал</th><th scope="col">Партия</th><th scope="col">Состояние</th><th scope="col">Версия</th><th scope="col">Акт</th></tr></thead>
        <tbody>{queue.map(row => <tr key={row.caseId}>
          <td>{row.sku} · {row.name}</td><td>{row.lotNumber}</td><td>{states[row.state]}</td><td>{row.revision ?? '—'}</td>
          <td><button className="secondary" disabled={busy} onClick={() => void run(() => selectCase(row.caseId))}>Открыть</button></td>
        </tr>)}</tbody>
      </table></div>
      {!queue.length && <p>Записей для входного контроля нет.</p>}
      {lot && isQa && <form key={lot} onSubmit={submit(async (data, form) => {
        await mutate(base + '/lots/' + lot + '/assign', { versionId: value(data, 'versionId'), reason: value(data, 'reason') },
          async () => { form.reset(); await loadQueue() })
      }, 'Контроль назначен')}>
        <h3>Назначить контроль поступившей партии</h3>
        <button type="button" className="secondary" disabled={busy}
          onClick={() => void run(() => selectItem(lots.find(row => row.lotId === lot)?.itemId ?? ''))}>Выбрать требования партии</button>
        {itemId === lots.find(row => row.lotId === lot)?.itemId && <label>Версия<select name="versionId" required>
          <option value="">Выберите версию</option>
          {versions.filter(row => row.required).map(row => <option key={row.versionId} value={row.versionId}>Версия {row.revision}</option>)}
        </select></label>}
        <label>Основание<textarea name="reason" required maxLength={800} /></label>
        <button disabled={busy || itemId !== lots.find(row => row.lotId === lot)?.itemId}>Назначить</button>
      </form>}
    </section>
    {entry && <section className="card" key={entry.caseId + ':' + entry.state + ':' + entry.attempt}>
      <h2>{entry.sku} · {entry.lotNumber}</h2>
      <p>{states[entry.state]} {entry.revision ? '· Версия ' + entry.revision : ''}</p>
      {entry.program && <p>Программа контроля · {entry.program}</p>}
      <Originals key={entry.caseId} caseId={entry.caseId} canUpload={isQa} busy={busy}
        read={read} send={send} run={run} filesChanged={setFiles} />
      {entry.reviewReason && <p>Разбор ОТК · {entry.reviewReason} {entry.resolvedArrivedAt && new Date(entry.resolvedArrivedAt).toLocaleString('ru-RU')}</p>}
      {entry.state === 'review' && isQa && <form onSubmit={submit(async data => {
        const body = entry.kind === 'legacy' ? { legacyVersionId: value(data, 'versionId') } :
          { confirmedArrivedAt: iso(value(data, 'arrivedAt')) }
        await mutate(base + '/cases/' + entry.caseId + '/review', { ...body, reason: value(data, 'reason') },
          async () => { await selectCase(entry.caseId); await loadQueue() })
      }, 'Разбор сохранён')}>
        {entry.reportedArrivedAt && <p>Заявленное время · {new Date(entry.reportedArrivedAt).toLocaleString('ru-RU')}</p>}
        {entry.kind === 'legacy' ? <label>Версия для ранее установленной блокировки<select name="versionId" required>
          <option value="">Выберите версию</option>
          {versions.filter(row => row.required).map(row => <option key={row.versionId} value={row.versionId}>Версия {row.revision}</option>)}
        </select></label> : <label>Подтверждённое время поступления<input name="arrivedAt" type="datetime-local" required step="1" /></label>}
        <label>Основание и подтверждающие сведения<textarea name="reason" required maxLength={800} /></label>
        <button disabled={busy}>Сохранить разбор</button>
      </form>}
      {(isQa && (entry.state === 'negative' || entry.state === 'pending')) && <form onSubmit={submit(async data => {
        const fields = entry.criteria ?? []
        const body = { number: value(data, 'number'), inspectedOn: value(data, 'inspectedOn'), expectedAttempt: entry.attempt,
          repeatProgram: value(data, 'repeatProgram') || undefined, fileIds: data.getAll('fileIds'), conclusion: value(data, 'conclusion'), reason: value(data, 'reason'),
          observations: fields.map((row, index) => ({ field: row.field, value: value(data, 'observation' + index) || undefined,
            observedAt: iso(value(data, 'observedAt')) })),
          results: fields.map((row, index) => ({ field: row.field, result: value(data, 'result' + index) })) }
        await mutate(base + '/cases/' + entry.caseId + '/reports', body,
          async () => { await selectCase(entry.caseId); await loadQueue() })
      }, 'Акт сохранён')}>
        <h3>{entry.state === 'negative' ? 'Повторный контроль' : 'Новый акт'}</h3>
        <div className="quality-fields">
          <label>Номер акта<input name="number" required maxLength={120} /></label>
          <label>Дата акта<input name="inspectedOn" type="date" required defaultValue={today()} /></label>
          <label>Время измерений<input name="observedAt" type="datetime-local" required step="1" /></label>
        </div>
        {entry.state === 'negative' && <label>Утверждённая программа повторного контроля<input name="repeatProgram" required maxLength={500} /></label>}
        {(entry.criteria ?? []).map((row, index) => <fieldset key={row.field} className="quality-fields">
          <legend>{row.field} · {row.unit}</legend>
          <p>{row.criterion} · {row.method}</p>
          <label>Первичное значение<input name={'observation' + index} maxLength={400} /></label>
          <label>Соответствие<select name={'result' + index} required defaultValue="">
            <option value="">Выберите результат</option>
            {Object.entries(results).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
        </fieldset>)}
        {files.length > 0 && <fieldset><legend>Оригиналы акта</legend>
          {files.map(file => <label key={file.fileId}><input type="checkbox" name="fileIds" value={file.fileId} /> {file.name}</label>)}
        </fieldset>}
        <label>Заключение<select name="conclusion" required defaultValue="">
          <option value="">Выберите заключение</option><option value="positive">Положительное</option><option value="negative">Отрицательное</option>
          {entry.state === 'negative' && <option value="pending_decision">Передать на заключение</option>}
        </select></label>
        <label>Обоснование<textarea name="reason" required maxLength={800} /></label>
        <button disabled={busy}>Оформить акт</button>
      </form>}
      {entry.state === 'awaiting_decision' && <form onSubmit={submit(async data => {
        const report = entry.reports?.at(-1)
        if (!report) throw new Error('Результаты повторного контроля не найдены.')
        await mutate(base + '/cases/' + entry.caseId + '/reports/' + report.reportId + '/decision',
          { conclusion: value(data, 'conclusion'), reason: value(data, 'reason') },
          async () => { await selectCase(entry.caseId); await loadQueue() })
      }, 'Заключение сохранено')}>
        <h3>Заключение по повторному контролю</h3>
        <label>Заключение<select name="conclusion" required defaultValue="">
          <option value="">Выберите заключение</option><option value="positive">Положительное</option><option value="negative">Отрицательное</option>
        </select></label>
        <label>Обоснование<textarea name="reason" required maxLength={800} /></label>
        <button disabled={busy}>Сохранить заключение</button>
      </form>}
      {entry.reports?.length ? <h3>История актов</h3> : null}
      {entry.reports?.map(report => <details key={report.reportId}>
        <summary>{report.number} · {report.inspectedOn} · {states[report.conclusion ?? 'awaiting_decision']}</summary>
        <p>{report.reason ?? report.observationNote} · Автор {report.authorId}</p><p>Версия {report.versionId} · {report.program}</p>
        {report.fileIds.length > 0 && <p>Оригиналы · {report.fileIds.map(id => files.find(file => file.fileId === id)?.name ?? id).join(', ')}</p>}
        <ul>{report.observations.map(row => <li key={row.field}>{row.field} · {row.value ?? 'Нет значения'} · {results[report.results.find(result => result.field === row.field)?.result ?? '']}</li>)}</ul>
      </details>)}
    </section>}
    {isQa && <section className="card">
      <h2>Перечень входного контроля</h2>
      <label>Материал<select value={itemId} disabled={busy} onChange={e => void run(() => selectItem(e.target.value))}>
        <option value="">Выберите материал</option>
        {materials.map(row => <option key={row.itemId} value={row.itemId}>{row.sku} · {row.name}</option>)}
      </select></label>
      {itemId && <form key={itemId + ':' + (latest?.revision ?? 0)} onSubmit={submit(async (data, form) => {
        await mutate(base + '/items/' + itemId + '/versions', { baseRevision: latest?.revision ?? 0, required,
          criteria: required ? fields.map(({ id: _id, ...row }) => row) : [], program: required ? program : undefined,
          reason: value(data, 'reason') }, async () => { form.reset(); await selectItem(itemId); await loadQueue() })
      }, 'Версия опубликована')}>
        <p>{latest?.required ? 'В перечне · версия ' + latest.revision : 'Вне перечня'}</p>
        <label>Действие<select value={String(required)} onChange={e => setRequired(e.target.value === 'true')}>
          <option value="true">Опубликовать требования</option>
          {latest?.required && <option value="false">Исключить материал</option>}
        </select></label>
        {required && <>
          <label>Утверждённая программа контроля<input required maxLength={500} value={program} onChange={e => setProgram(e.target.value)} /></label>
          {fields.map((row, index) => <fieldset key={row.id} className="quality-fields"><legend>Характеристика {index + 1}</legend>
            {(['field', 'unit', 'criterion', 'method'] as const).map((key, index) => <label key={key}>
              {['Поле', 'Единица', 'Ссылка на критерий', 'Ссылка на методику'][index]}
              <input required maxLength={[120, 40, 400, 400][index]} value={row[key]}
                onChange={e => setFields(values => values.map(value => value.id === row.id ? { ...value, [key]: e.target.value } : value))} />
            </label>)}
            {fields.length > 1 && <button type="button" className="secondary" onClick={() => setFields(rows => rows.filter(value => value.id !== row.id))}>Убрать поле</button>}
          </fieldset>)}
          {fields.length < 40 && <button type="button" className="secondary" onClick={() => setFields(rows => [...rows, newField()])}>Добавить поле</button>}
        </>}
        <label>Основание изменения<textarea name="reason" required maxLength={800} /></label>
        <button disabled={busy}>Опубликовать версию</button>
      </form>}
      {versions.map(row => <details key={row.versionId}>
        <summary>Версия {row.revision} · {row.required ? 'Включён' : 'Исключён'} · {new Date(row.effectiveAt).toLocaleString('ru-RU')}</summary>
        <p>{row.reason} · Автор {row.authorId}</p>
        {row.required && <><p>{row.program}</p><ul>{row.criteria.map(field => <li key={field.field}>{field.field} · {field.unit} · {field.criterion} · {field.method}</li>)}</ul></>}
      </details>)}
    </section>}
  </>
}
