import { ClosedMixes } from './mixing/ClosedMixes'
import { PlanRows, comparisonLabels, targetFields, qualityFields, type Field, type Fields } from './planning/PlanRows'
import { MixOutputs, type MixOutput } from './planning/MixOutputs'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { CatalogItem } from './warehouse-model'
import { StageDependenciesEditor, StageDependenciesSummary } from './StageDependencies'
import type { StageDependency } from './StageDependencies'
import { RouteConfirmation } from './RouteConfirmation'
import { OperationIssue } from './OperationIssue'
import type { ConfirmedRoute } from './OperationIssue'
import { WorkshopQueue } from './WorkshopQueue'
import { RawMaterialDemand } from './RawMaterialDemand'

export const ordersPath = '/production-orders'
const statusNames: Record<string, string> = { submitted: 'На рассмотрении', returned: 'На доработке', approved: 'Утверждено' }
const actionNames: Record<string, string> = {
  submit: 'Направлено', approve: 'Утверждено технологом', force_approve: 'Форсировано',
  return: 'Возвращено', resubmit: 'Направлено повторно',
  continue_after_withdrawal: 'Решение продолжить по отозванной версии', pause_after_withdrawal: 'Приостановлено из-за отзыва',
}
const priorityLabels: Record<string, string> = { low: 'Низкий', normal: 'Обычный', high: 'Высокий' }

type Source = { type: 'experimental' | 'card' | 'copy'; cardId?: string; versionId?: string; orderId?: string }
export type Planning = {
  source?: Source
  result?: { kind?: string; itemId?: string; format?: string; quantity?: string; unit?: string }
  priority?: string
  dueDate?: string
  requirements?: { mixOutputs?: MixOutput[]; recipeBasis?: { mass: string; unit: string }; construction?: string; operations?: Fields[]; stageDependencies?: StageDependency[]; materials?: Fields[]; targets?: Fields[]; criteria?: Fields[] }
  route?: { mixing?: boolean; mixingStage?: string; batches?: Fields[]; needs?: Fields[]; selections?: Fields[] }
}
type OrderSummary = { orderId: string; number: string; title: string; status: string; version: number; priority: string }
type Card = { cardId: string; code: string; defaultPublishedVersionId: string | null;
  versions: { versionId: string; version: number; status: string; requirements: { mixOutputs?: MixOutput[] } }[] }
type Snapshot = { title: string; description: string; plan: Planning; proposedItems: CatalogItem[] }
type Version = { versionId: string; baseVersionId: string | null; version: number; reason: string; authorId: string; at: string; proposal: boolean;
  cardWithdrawn: boolean; cardVersionId: string | null; cardDraftVersionId: string | null; snapshot: Snapshot }
type Order = { orderId: string; number: string; status: string; currentVersionId: string; approvedVersionId: string | null;
  versionError?: { id: string; startId: string | null; operationId: string; versionId: string; severity: 'critical' | 'noncritical'; reason: string; authorId: string; at: string; permitted: boolean }
  routeConfirmation?: ConfirmedRoute; versions: Version[]; decisions: { applicability?: { kind: 'planned' | 'noncritical'; continuation: 'current_cycle'; reason: string }; action: string; reason: string; versionId: string; authorId: string; at: string }[] }
type Read = <T>(path: string) => Promise<T>
type Write = <T>(path: string, body: object, key: string) => Promise<T>
type Run = (action: () => Promise<unknown>, success?: string) => Promise<void>

const stageFields: Field[] = [
  { key: 'stage', label: 'Стадия' }, { key: 'requirements', label: 'Требования к стадии' },
  { key: 'critical', label: 'Критическая стадия', kind: 'check' },
]
const materialFields: Field[] = [
  { key: 'itemId', label: 'Материал', kind: 'item' }, { key: 'quantityPerBatch', label: 'Норма материала', kind: 'decimal' },
]
const batchFields: Field[] = [
  { key: 'mixType', label: 'Вид замеса из требований' },
  { key: 'count', label: 'Число замесов', kind: 'count' }, { key: 'mass', label: 'Масса одного замеса', kind: 'decimal' },
  { key: 'unit', label: 'Единица массы' },
]
const needFields: Field[] = [
  { key: 'itemId', label: 'Полуфабрикат', kind: 'item' }, { key: 'quantity', label: 'Недостающее количество', kind: 'decimal' },
  { key: 'unit', label: 'Единица' },
]
export async function orderReferences(read: Read) {
  const [inventory, cards, orders] = await Promise.all([
    read<{ items: CatalogItem[] }>('/items'),
    read<{ cards: Card[] }>(ordersPath + '/tech-cards'),
    read<{ orders: OrderSummary[] }>(ordersPath),
  ])
  return { items: inventory.items, cards: cards.cards, orders: orders.orders }
}
export type References = Awaited<ReturnType<typeof orderReferences>>

export function OrderPlanFields({ plan, update, references, proposed = [], editableSource, chief, linkedCard }: {
  plan: Planning; update: (next: Planning) => void; references: References; proposed?: CatalogItem[];
  editableSource?: boolean; chief: boolean; linkedCard?: boolean
}) {
  const { source, result, requirements = {}, route = {} } = plan
  const items = [...references.items, ...proposed.filter(item => !references.items.some(entry => entry.itemId === item.itemId))]
  const card = references.cards.find(entry => entry.cardId === source?.cardId)
  const isExplicit = !editableSource || source?.type === 'experimental' || !source
  const stages = [...new Set((requirements.operations ?? []).map(row => String(row.stage ?? '')).filter(stage => stage.trim()))]
  const text = (value: string) => value.trim() ? value : undefined
  return <>
    {editableSource && <fieldset>
      <legend>Источник</legend>
      {(source?.type === 'card' || source?.type === 'copy') && Boolean(requirements.mixOutputs?.length) && <p>Перед выбором карты или копии уберите экспериментальные выходы замеса в разделе «Эксперимент».</p>}
      <label>Способ создания<select value={source?.type ?? ''}
        onChange={event => update({ ...plan, source: event.target.value ? { type: event.target.value as Source['type'] } : undefined })}>
        <option value="">Выберите</option><option value="card">Техкарта</option><option value="experimental">Эксперимент</option>
        <option value="copy">Копия ПЗ</option>
      </select></label>
      {source?.type === 'card' && <>
        <label>Действующая техкарта<select value={source.cardId ?? ''} onChange={event => update({ ...plan,
          source: { type: 'card', cardId: event.target.value || undefined } })}>
          <option value="">Выберите</option>
          {references.cards.filter(entry => entry.defaultPublishedVersionId).map(entry => <option key={entry.cardId}
            value={entry.cardId}>{entry.code}</option>)}
        </select></label>
        {card && <label>Версия<select value={source.versionId ?? ''} onChange={event => update({ ...plan,
          source: { ...source, versionId: event.target.value || undefined } })}>
          <option value="">Последняя утверждённая</option>
          {card.versions.filter(version => version.status === 'published').map(version =>
            <option key={version.versionId} value={version.versionId}>Версия {version.version}</option>)}
        </select></label>}
        {card && <MixOutputs rows={card.versions.find(version =>
          version.versionId === (source.versionId ?? card.defaultPublishedVersionId))?.requirements.mixOutputs} items={references.items} />}
      </>}
      {source?.type === 'copy' && <label>Исходное ПЗ<select value={source.orderId ?? ''} onChange={event => update({ ...plan,
        source: { ...source, orderId: event.target.value || undefined } })}>
        <option value="">Выберите</option>
        {references.orders.map(order => <option key={order.orderId} value={order.orderId}>{order.number} · {order.title}</option>)}
      </select></label>}
    </fieldset>}
    <fieldset>
      <legend>Плановый результат</legend>
      <label>Тип результата<select value={result?.kind ?? ''} onChange={event => update({ ...plan, result: {
        ...result, kind: event.target.value || undefined, itemId: undefined, unit: undefined,
      } })}>
        <option value="">Выберите</option><option value="intermediate">Полуфабрикат</option><option value="finished">Готовое изделие</option>
      </select></label>
      <label>Номенклатура<select value={result?.itemId ?? ''} onChange={event => {
        const item = items.find(entry => entry.itemId === event.target.value)
        update({ ...plan, result: { ...result, itemId: item?.itemId, kind: item?.kind ?? result?.kind, unit: item?.unit } })
      }}>
        <option value="">Выберите</option>
        {items.filter(item => ['intermediate', 'finished'].includes(item.kind) && (!result?.kind || item.kind === result.kind))
          .map(item => <option key={item.itemId} value={item.itemId}>{item.name} · {item.sku}</option>)}
      </select></label>
      <label>Формат<input value={result?.format ?? ''} onChange={event => update({ ...plan,
        result: { ...result, format: text(event.target.value) } })} /></label>
      <label>Количество<input inputMode="decimal" value={result?.quantity ?? ''} onChange={event => update({
        ...plan, result: { ...result, quantity: text(event.target.value.replace(',', '.')) },
      })} /></label>
      <label>Единица<input value={result?.unit ?? ''} onChange={event => update({ ...plan, result: { ...result, unit: text(event.target.value) } })} /></label>
      <label>Приоритет<select value={plan.priority ?? 'normal'} onChange={event => update({ ...plan, priority: event.target.value })}>
        {Object.entries(priorityLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label>Срок<input type="date" value={plan.dueDate ?? ''} onChange={event => update({ ...plan, dueDate: event.target.value || undefined })} /></label>
    </fieldset>
    {source?.type === 'copy' && editableSource && <p className="muted">Маршрут, требования и рецептура копируются из исходного ПЗ.</p>}
    {source?.type !== 'copy' && <>
      {isExplicit && <>
        <label>Конструкция<textarea value={requirements.construction ?? ''} onChange={event => update({ ...plan,
          requirements: { ...requirements, construction: text(event.target.value) } })} /></label>
        <PlanRows label="Стадии маршрута" fields={stageFields} rows={requirements.operations ?? []}
          items={items} maximum={20} update={operations => update({ ...plan, requirements: { ...requirements, operations } })} />
        {linkedCard ? <StageDependenciesSummary dependencies={requirements.stageDependencies} /> :
          <StageDependenciesEditor dependencies={requirements.stageDependencies}
            stages={(requirements.operations ?? []).map(stage => String(stage.stage ?? ''))}
            update={stageDependencies => update({ ...plan, requirements: { ...requirements, stageDependencies } })} />}
        <MixOutputs rows={requirements.mixOutputs} items={references.items} update={linkedCard ? undefined :
          mixOutputs => update({ ...plan, requirements: { ...requirements, mixOutputs } })} />
        <p>Норма {recipeBasisLabel(requirements.recipeBasis)}</p>
        <PlanRows label="Рецептура" fields={materialFields} rows={requirements.materials ?? []}
          items={references.items.filter(item => item.kind !== 'finished')} maximum={30}
          update={materials => update({ ...plan, requirements: { ...requirements, materials } })} />
      </>}
      <PlanRows label="Целевые параметры" fields={targetFields} rows={requirements.targets ?? []} items={items} maximum={32}
        update={targets => update({ ...plan, requirements: { ...requirements, targets } })} />
      <PlanRows label="Критерии качества" fields={qualityFields} rows={requirements.criteria ?? []} items={items} maximum={32}
        update={criteria => update({ ...plan, requirements: { ...requirements, criteria } })} />
    </>}
    {!(editableSource && source?.type === 'copy') && <fieldset>
      <legend>План замесов</legend>
      <label>Применимость замеса<select value={route.mixing === undefined ? '' : String(route.mixing)} onChange={event =>
        update({ ...plan, route: { ...route, mixing: !event.target.value ? undefined : event.target.value === 'true',
          mixingStage: event.target.value === 'true' ? route.mixingStage : undefined,
          batches: event.target.value === 'true' ? route.batches : undefined } })}>
        <option value="">Укажите</option><option value="true">Нужен</option><option value="false">Не нужен</option>
      </select></label>
      {!editableSource && route.mixing && <label>Стадия замеса
        <select value={route.mixingStage ?? ''} onChange={event =>
          update({ ...plan, route: { ...route, mixingStage: event.target.value } })}>
          <option value="" disabled>Выберите стадию</option>
          {route.mixingStage && !stages.includes(route.mixingStage) &&
            <option value={route.mixingStage} disabled>{route.mixingStage} · удалена из плана</option>}
          {stages.map(stage => <option key={stage} value={stage}>{stage}</option>)}
        </select>
      </label>}
      {route.mixing && <PlanRows label="Замесы" fields={batchFields} rows={route.batches ?? []} items={items} maximum={32}
        update={batches => update({ ...plan, route: { ...route, batches } })} />}
    </fieldset>}
    {chief && <PlanRows label="Потребность в полуфабрикатах" fields={needFields} rows={route.needs ?? []}
      items={references.items.filter(item => item.kind === 'intermediate')} maximum={32}
      update={needs => update({ ...plan, route: { ...route, needs } })} />}
    {editableSource && <p>Для подбора суспензии сохраните черновик и нажмите «Проверить полноту».</p>}
    {route.selections?.map((row, i) => <p key={i}>Выбрано без резерва · {row.quantity} {row.unit} · {row.positionId}</p>)}
    {chief && Boolean(route.selections?.length) && <button type="button" onClick={() =>
      update({ ...plan, route: { ...route, selections: [] } })}>Снять выбор суспензии</button>}
  </>
}

function OrderHistory({ order, items, csrf, decide, busy, chief }: {
  order: Order; items: CatalogItem[]; csrf?: string; busy: boolean; chief: boolean
  decide: (segment: string, body: object) => void
}) {
  const mix = order.routeConfirmation?.mixingOperation
  const error = order.versionError
  return <details>
    <summary>Версии и решения</summary>
    {error && <p role="alert">
      {!error.startId ? (error.severity === 'critical' ? 'Критическая' : 'Некритическая') + ' ошибка до запуска.'
        : error.severity === 'critical'
        ? 'Критическая ошибка. Требуются безопасная остановка и изоляция. Физическое выполнение не подтверждено.'
        : error.permitted ? 'Некритическая ошибка. Решение относится только к исходному циклу.' : 'Некритическая ошибка. Продолжение запрещено до решения.'}
      {' '}Новые циклы запрещены. Версия {order.versions.find(v => v.versionId === error.versionId)?.version} · {error.reason} · {error.authorId} · {new Date(error.at).toLocaleString()}
    </p>}
    {mix && !mix.closed && (!error || (error.operationId === mix.operationId && error.severity !== 'critical')) && <form key={error?.id ?? 'new'} className="inline-form" onSubmit={event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      decide('/mix-errors', { versionId: order.approvedVersionId, operationId: mix.operationId,
        severity: data.get('severity'), reason: data.get('errorReason') })
    }}>
      <label>Ошибка версии запуска<select required name="severity" defaultValue="">
        <option value="">Выберите критичность</option>
        {!error && <option value="noncritical">Некритическая · ждать решения по предложению</option>}
        <option value="critical">Критическая · требуются безопасная остановка и изоляция замеса</option>
      </select></label>
      <label>Обоснование критичности<textarea name="errorReason" maxLength={500} required /></label>
      <button disabled={busy}>Зарегистрировать ошибку и запретить новые циклы</button>
    </form>}
    {order.decisions.map(entry => <p key={entry.versionId + entry.action}>
      {order.versions.some(v => v.versionId === entry.versionId && v.proposal) && 'Предложение без применения ко всему ПЗ. Версию замеса смотрите в журнале · '}
      {entry.applicability && <>{entry.applicability.kind === 'planned' ? 'Плановая правка' : 'Исправление некритической ошибки'} · разрешено продолжить текущий цикл · {entry.applicability.reason}<br /></>}
      {actionNames[entry.action]} · версия {order.versions.find(v => v.versionId === entry.versionId)?.version} · {new Date(entry.at).toLocaleString()} · {entry.reason}<br /><small>Автор {entry.authorId}</small>
    </p>)}
    {order.versions.map(version => <details key={version.versionId}>
      <summary>Версия {version.version}{version.proposal ? ' · Предложение' : ''} · {version.reason}</summary>
      <p>{version.snapshot.title} · {version.snapshot.description}</p>
      <p>{new Date(version.at).toLocaleString()} · {version.authorId}</p>
      {version.cardVersionId && <p>Версия техкарты {version.cardVersionId}{version.cardWithdrawn ? ' · Отозвана' : ''}</p>}
      {version.cardDraftVersionId && <p>Черновая версия техкарты {version.cardDraftVersionId}</p>}
      <PlanSummary snapshot={version.snapshot} items={items} />
      {version.proposal && version === order.versions[0] && mix && !mix.closed && error?.severity !== 'critical' && !version.cardWithdrawn &&
        version.baseVersionId === order.currentVersionId && !order.decisions.some(d => d.versionId === version.versionId) &&
        <form key={error?.id ?? 'planned'} className="inline-form" onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          decide('/mix-proposals/' + version.versionId + '/decision', {
            baseVersionId: version.baseVersionId, operationId: mix.operationId,
            action: chief ? 'force_approve' : 'approve', reason: form.get('reason'),
            applicability: { kind: form.get('kind'), errorId: error?.id, continuation: form.get('continuation'), reason: form.get('basis') },
          })
        }}>
          <p>Это решение не переключает требования. Оператор подтверждает переход лично.</p>
          {error ? <label><input type="checkbox" name="kind" value="noncritical" required />Исправление некритической ошибки</label>
            : <label><input type="checkbox" name="kind" value="planned" required />Плановая правка</label>}
          <label><input type="checkbox" name="continuation" value="current_cycle" required />Разрешаю продолжить текущий цикл</label>
          <label>Обоснование продолжения<textarea name="basis" maxLength={500} required /></label>
          <label>Причина утверждения предложения<textarea name="reason" maxLength={500} required={chief} /></label>
          <button disabled={busy}>{chief ? 'Форсировать утверждение предложения' : 'Утвердить предложение'}</button>
        </form>}
      {csrf && !version.proposal && version.snapshot.plan.route?.mixing && order.decisions.some(entry =>
        entry.versionId === version.versionId && ['approve', 'force_approve'].includes(entry.action)) &&
        <ClosedMixes csrf={csrf} orderId={order.orderId} versionId={version.versionId} />}
    </details>)}
  </details>
}

function recipeBasisLabel(basis?: { mass: string; unit: string }) {
  return basis?.mass && basis.unit ? `на ${basis.mass} ${basis.unit}` : '· базовая масса не указана'
}

function PlanSummary({ snapshot, items }: { snapshot: Snapshot; items: CatalogItem[] }) {
  const { result, dueDate, requirements, route } = snapshot.plan
  return <>
    <p>{result?.quantity} {result?.unit} · {result?.format || (result?.kind === 'intermediate' ? 'Полуфабрикат' : 'Готовое изделие')}
      {dueDate && ' · Срок ' + dueDate}</p>
    {requirements?.construction && <p>{requirements.construction}</p>}
    {snapshot.proposedItems.map(item => <p key={item.itemId}>Проектная позиция · {item.name} · {item.sku}</p>)}
    <ol>{requirements?.operations?.map(stage => <li key={String(stage.stage)}>
      {stage.stage} · {stage.requirements}{stage.critical && ' · Критическая стадия'}
    </li>)}</ol>
    <StageDependenciesSummary dependencies={requirements?.stageDependencies} />
    {route?.selections?.map((row, i) => <p key={i}>Суспензия · {row.quantity} {row.unit} · {row.positionId}</p>)}
    {route?.mixingStage && <p>Стадия замеса · {route.mixingStage}</p>}
    {requirements?.materials?.map(material => {
      const item = items.find(row => row.itemId === material.itemId) ?? snapshot.proposedItems.find(row => row.itemId === material.itemId)
      const norm = material.quantityPerBatch
      return <p key={String(material.itemId)}>{item?.name ?? material.itemId} · {norm
        ? <>Норма {norm} {item?.unit} {recipeBasisLabel(requirements.recipeBasis)}</> : 'Норма не указана'}</p>
    })}
    {requirements?.targets?.map((target, i) => <p key={i}>{target.field} · {target.value} {target.unit}</p>)}
    {requirements?.criteria?.map((criterion, i) => <p key={i}>
      {criterion.field} · {comparisonLabels[String(criterion.comparison)]} {criterion.value} {criterion.unit} · {criterion.method}
    </p>)}
    {route?.mixing && <MixOutputs rows={requirements?.mixOutputs} items={items} />}
    {route?.batches?.map((batch, i) => <p key={i}>{batch.mixType ?? 'Вид не указан'} · {batch.count} × {batch.mass} {batch.unit}</p>)}
  </>
}

export function ProductionOrders({ chief, busy, read, write, run, queueSession }: {
  chief: boolean; busy: boolean; read: Read; write: Write; run: Run; queueSession?: string
}) {
  const [references, setReferences] = useState<References>()
  const [order, setOrder] = useState<Order>()
  const selection = useRef(0)
  const displayedSelection = selection.current
  const [edit, setEdit] = useState<Snapshot & { baseVersionId: string }>()
  const [action, setAction] = useState<{ name: string; baseVersionId: string }>()
  const [issued, setIssued] = useState<{ csrf: string; workshopId: string }>()
  const pending = useRef<{ body: string; key: string }>(undefined)
  const current = order?.versions.find(version => version.versionId === order.currentVersionId)
  const lastReturn = order?.decisions.findLast(entry => entry.action === 'return')
  const withdrawalDecision = order?.decisions.find(entry => entry.versionId === order.currentVersionId && entry.action.endsWith('_after_withdrawal'))
  const refresh = async () => {
    const intent = selection.current
    if (order) setOrder(undefined)
    setReferences(await orderReferences(read))
    if (order) {
      const refreshed = await read<Order>(ordersPath + '/' + order.orderId)
      setOrder(previous => selection.current === intent ? refreshed : previous)
    }
  }
  useEffect(() => { void run(refresh) }, [])
  function mutate(segment: string, body: object) {
    if (!order) return
    const path = ordersPath + '/' + order.orderId + segment
    const fingerprint = path + JSON.stringify(body)
    if (pending.current?.body !== fingerprint) pending.current = { body: fingerprint, key: crypto.randomUUID() }
    const key = pending.current.key
    void run(async () => {
      const result = await write<Order>(path, body, key)
      setOrder(segment === '/mix-errors' || segment.startsWith('/mix-proposals/') ? await read<Order>(ordersPath + '/' + order.orderId) : result)
      pending.current = undefined
      setEdit(undefined)
      setAction(undefined)
      setReferences(await orderReferences(read))
    }, 'Изменение подтверждено сервером')
  }
  return <section className="card">
    <h1>ПЗ</h1>
    <button className="secondary" disabled={busy} onClick={() => void run(refresh)}>Обновить ПЗ</button>
    {references?.orders.length === 0 && <p>Направленных ПЗ пока нет.</p>}
    <ul className="records">{references?.orders.map(entry => <li key={entry.orderId}>
      <button className="secondary" disabled={busy} onClick={() => {
        const intent = ++selection.current
        setOrder(undefined)
        setEdit(undefined)
        setAction(undefined)
        void run(async () => {
          const next = await read<Order>(ordersPath + '/' + entry.orderId)
          setOrder(previous => selection.current === intent ? next : previous)
        })
      }}>{entry.number} · {entry.title}</button>
      <p className="muted">{statusNames[entry.status]} · Версия {entry.version} · {priorityLabels[entry.priority]}</p>
    </li>)}</ul>
    {order && current && references && <article>
      <h2>{order.number} · {current.snapshot.title}</h2>
      <p>{statusNames[order.status]} · Версия {current.version} · Подтверждено сервером</p>
      {order.approvedVersionId && order.approvedVersionId !== current.versionId && <p>Предыдущая утверждённая версия сохранена в истории.</p>}
      {current.cardWithdrawn && <p role="status">{withdrawalDecision ? actionNames[withdrawalDecision.action] :
        'Техкарта отозвана. Незапущенные стадии требуют решения начальника или технолога.'}</p>}
      <p>{current.snapshot.description}</p>
      <PlanSummary snapshot={current.snapshot} items={references.items} />
      {order.status === 'approved' && order.approvedVersionId === current.versionId &&
        <RawMaterialDemand key={[displayedSelection, order.orderId, current.versionId, order.routeConfirmation?.versionId].join(':')}
          orderPath={ordersPath + '/' + order.orderId} orderId={order.orderId}
          versionId={current.versionId} items={references.items} batches={current.snapshot.plan.route?.batches} />}
      {!edit && !action && <div className="button-row">
        {(order.status !== 'returned' || chief) && <button disabled={busy} onClick={() => setEdit({ ...current.snapshot, baseVersionId: current.versionId })}>Изменить требования</button>}
        {order.status === 'submitted' && !chief && <>
          <button disabled={busy || current.cardWithdrawn} onClick={() => setAction({ name: 'approve', baseVersionId: current.versionId })}>Утвердить</button>
          <button className="secondary" disabled={busy} onClick={() => setAction({ name: 'return', baseVersionId: current.versionId })}>Вернуть на доработку</button>
        </>}
        {order.status !== 'approved' && chief && <button disabled={busy || current.cardWithdrawn}
          onClick={() => setAction({ name: 'force_approve', baseVersionId: current.versionId })}>Форсировать</button>}
        {order.status === 'returned' && chief && <button disabled={busy || lastReturn?.versionId === current.versionId || current.cardWithdrawn}
          onClick={() => setAction({ name: 'resubmit', baseVersionId: current.versionId })}>Направить повторно</button>}
        {order.status === 'approved' && current.cardWithdrawn && !withdrawalDecision && <>
          <button disabled={busy} onClick={() => setAction({ name: 'continue_after_withdrawal', baseVersionId: current.versionId })}>Разрешить продолжение</button>
          <button disabled={busy} onClick={() => setAction({ name: 'pause_after_withdrawal', baseVersionId: current.versionId })}>Приостановить</button>
        </>}
      </div>}
      {order.status === 'returned' && <p>Замечание технолога · {lastReturn?.reason}</p>}
      {action && <form className="inline-form" onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        mutate('/decision', { baseVersionId: action.baseVersionId, action: action.name, reason: new FormData(event.currentTarget).get('reason') })
      }}>
        <label>Причина или комментарий<textarea name="reason" maxLength={500} required={!['approve', 'resubmit'].includes(action.name)} /></label>
        <button disabled={busy}>Подтвердить решение</button>
        <button type="button" className="secondary" onClick={() => setAction(undefined)}>Закрыть</button>
      </form>}
      {edit && <form className="inline-form" onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        const replacement = data.get('replacementCard')
        mutate('/versions', { ...edit, reason: data.get('reason'), cardDraft: data.has('cardDraft'),
          replacementCard: replacement ? { cardId: replacement } : undefined })
      }}>
        <label>Название<input value={edit.title} onChange={event => setEdit({ ...edit, title: event.target.value })} /></label>
        <label>Описание<textarea value={edit.description} onChange={event => setEdit({ ...edit, description: event.target.value })} /></label>
        <OrderPlanFields plan={edit.plan} update={plan => setEdit({ ...edit, plan })} references={references} chief={chief}
          proposed={edit.proposedItems} linkedCard={Boolean(current.cardVersionId)} />
        {edit.proposedItems.map(item => <fieldset key={item.itemId}>
          <legend>Проектная позиция</legend>
          <label>Артикул<input value={item.sku} required maxLength={80} onChange={event => {
            const sku = event.target.value
            setEdit({ ...edit, proposedItems: edit.proposedItems.map(entry => entry.itemId === item.itemId ? { ...entry, sku } : entry) })
          }} /></label>
        </fieldset>)}
        <label>Причина изменения<textarea name="reason" required maxLength={500} /></label>
        {current.cardVersionId && <label className="checkbox"><input type="checkbox" name="cardDraft" /> Создать отдельный черновик техкарты</label>}
        {current.cardVersionId && <label>Заменить версию техкарты<select name="replacementCard">
          <option value="">Сохранить текущую связь</option>
          {references.cards.filter(entry => entry.defaultPublishedVersionId).map(entry =>
            <option key={entry.cardId} value={entry.cardId}>{entry.code}</option>)}
        </select></label>}
        <button disabled={busy}>Сохранить версию</button>
        <button type="button" className="secondary" onClick={() => setEdit(undefined)}>Закрыть</button>
      </form>}
      {chief && queueSession && !edit && !action && order.status === 'approved' &&
        order.approvedVersionId === current.versionId && !order.routeConfirmation &&
        <RouteConfirmation<Order> key={queueSession + ':' + order.orderId + ':' + current.versionId}
          csrf={queueSession} orderId={order.orderId} versionId={current.versionId} disabled={busy}
          stages={current.snapshot.plan.requirements?.operations?.map(stage => typeof stage.stage === 'string' ? stage.stage : '') ?? []}
          dependencies={current.snapshot.plan.requirements?.stageDependencies} onConfirmed={confirmed => {
            if (selection.current !== displayedSelection) return
            setOrder(previous => selection.current === displayedSelection &&
              previous?.orderId === order.orderId && previous.currentVersionId === current.versionId ? confirmed : previous)
          }} />}
      {queueSession && !edit && !action && order.status === 'approved' && order.routeConfirmation &&
        order.routeConfirmation.versionId === current.versionId && order.approvedVersionId === current.versionId &&
        <OperationIssue key={queueSession + ':' + order.orderId + ':' + current.versionId} csrf={queueSession}
          orderId={order.orderId} route={order.routeConfirmation} disabled={busy} onIssued={workshopId => setIssued({ csrf: queueSession, workshopId })} />}
      <OrderHistory chief={chief} busy={busy} decide={mutate} csrf={queueSession} order={order} items={references.items} />
    </article>}
    {queueSession && <WorkshopQueue key={queueSession} csrf={queueSession} orders={references?.orders} issued={issued?.csrf === queueSession ? issued : undefined} />}
  </section>
}
