import { useLayoutEffect, useRef, useState } from 'react'
import { request } from '../api'

type Measurement = {
  eventId: string; versionId: string; startAuthorizationId: string; authorId: string; occurredAt: string
  packageCode: string; lotNumber: string; orderNumber: string; draw: string; quantity: string
  ack: string | null; stage: string; operation: string
  payload: { physicalQuantity: string; reservedRemaining: string; actualRemaining: string; unit: string; reservationId: string; reason: string }
}
type Inbox = { authorId: string; records: Measurement[] }
type Proposal = { reviewEventId: string; conflictId: string; spec: Record<string, string> }
type Document = {
  uncertainTime?: boolean
  type: string; eventId: string; authorId: string; occurredAt: string; status: string; physicalActionId: string
  payload: { quantity?: string; lotId?: string; remainingObserved?: string; reason?: string; conflictId?: string
    evidence?: Record<string, string>; spec?: Proposal['spec'] }
  variants: { id: string; quantity?: string; actualRemaining?: string; sha256: string }[]
  sha256: string
}
type Card = {
  repeatConflicts: string[]; priorReleaseId?: string
  unchanged: boolean; snapshot: string; draw: string; measurement: string; position: string; documents: Document[]
  holds: { reason: string }[]; confirmations: string[]; proposal: Proposal | null
}
type Stock = { positionId: string; physicalQuantity: string; reservedQuantity: string; availableQuantity: string; packageCode: string }
const conclusions = new Map([
  ['included', 'Вошёл в замер'], ['not_included', 'Не вошёл в замер'],
  ['physical_check_required', 'Нужна физическая проверка'],
])
const labels: Record<string, string> = {
  reserve_reconciled: 'Сверка', material_consumed: 'Расход', conflict_reviewed: 'Вывод',
  accounting_adjusted: 'Проводка', reserve_released: 'Снятие спора',
}

function Amounts({ spec }: { spec: Proposal['spec'] }) {
  return <p>Остаток {spec.physicalBefore} → {spec.physicalAfter} · резерв {spec.reserveBefore} → {spec.reserveAfter}
    {' '}· расход замеса {spec.consumedBefore} → {spec.consumedAfter} {spec.unit}. Разница {spec.difference} {spec.unit}.</p>
}

function Evidence({ card, stock }: { card: Card; stock: Stock }) {
  return <>
    <h2>Упаковка {stock.packageCode}</h2>
    <p>Склад {stock.physicalQuantity} · резерв {stock.reservedQuantity} · доступно {stock.availableQuantity}</p>
    {card.holds.map((h, i) => <p className="feedback error" key={i}>
      {h.reason === 'reserve_dispute' ? 'Спорная доступность заблокирована' : 'Ограничение склада · ' + h.reason}</p>)}
    <ul className="records">{card.documents.map(d => {
      const p = d.payload
      return <li key={d.eventId}>
        <strong>{labels[d.type]} {d.status === 'conflict' ? '· конфликт' : '· применено'}</strong>
        {d.uncertainTime && <p>Время подписи не подтверждено</p>}
        {p.quantity && <p>Количество {p.quantity} · остаток {p.remainingObserved} · партия {p.lotId}</p>}
        {p.evidence && <p>{conclusions.get(p.evidence.inclusion)} · {p.evidence.checks} · {p.evidence.qualityAndTraceability}</p>}
        {p.spec && <Amounts spec={p.spec} />}
        {p.reason && <p>{p.reason}</p>}
        <small>{d.eventId} · {d.occurredAt} · автор {d.authorId}</small>
        <details><summary>Оригинал и связи</summary>SHA-256 {d.sha256}
          {d.physicalActionId && <p>Действие {d.physicalActionId}</p>}
          {p.conflictId && <p>Конфликт {p.conflictId}</p>}
        </details>
        {d.variants.map(v => <p key={v.id}>Вариант {v.id} · {v.quantity ?? v.actualRemaining} · SHA-256 {v.sha256}</p>)}
      </li>
    })}</ul>
    {card.confirmations.map(id => <p key={id}>Подтверждение остатка {id}</p>)}
    <small>Снимок {card.snapshot}</small>
  </>
}

export function Reconciliation({ csrf, busy, run }: {
  csrf: string; busy: boolean; run: (action: () => Promise<unknown>) => Promise<void>
}) {
  const [list, setList] = useState<Inbox>()
  const [selected, select] = useState<Measurement>()
  const [detail, show] = useState<{ card: Card; stock: Stock }>()
  const current = useRef<AbortController | undefined>(undefined)
  function clear() {
    current.current?.abort()
    select(undefined)
    show(undefined)
    setList(undefined)
  }
  useLayoutEffect(() => {
    const channel = new BroadcastChannel('mf-session-changed')
    channel.onmessage = clear
    window.addEventListener('pagehide', clear)
    window.addEventListener('offline', clear)
    document.addEventListener('visibilitychange', clear)
    return () => {
      current.current?.abort()
      channel.close()
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('offline', clear)
      document.removeEventListener('visibilitychange', clear)
    }
  }, [])
  async function load(id?: string) {
    clear()
    const { signal } = current.current = new AbortController()
    const read = <T,>(path: string) => request<T>(path, { cache: 'no-store', csrf, signal })
    const inbox = await read<Inbox>('/sync/reconciliations')
    if (signal.aborted) return
    setList(inbox)
    const row = inbox.records.find(r => r.eventId === id)
    if (row?.ack) {
      const card = await read<Card>('/sync/investigations/' + row.ack)
      const lot = card.documents.find(d => d.eventId === card.draw)?.payload.lotId
      const stock = (await read<Stock[]>('/inventory?lotId=' + lot)).find(s => s.positionId === card.position)
      if (!stock || card.measurement !== row.eventId) throw Error('Проверьте позицию и документ')
      if (signal.aborted) return
      show({ card, stock })
    }
    select(row)
  }
  const card = detail?.card
  const conflicts = card?.documents.filter(d => d.type === 'material_consumed' && d.status === 'conflict') ?? []
  const reviewed = card?.documents.find(d => d.type === 'conflict_reviewed')
  const posted = card?.documents.find(d => d.type === 'accounting_adjusted')
  const released = card?.documents.some(d => d.type === 'reserve_released')
  const release = posted && !released && card?.unchanged && card.holds.length === 1 && card.holds[0].reason === 'reserve_dispute'
  const choices = reviewed ? conflicts.filter(d => card?.repeatConflicts.includes(d.eventId)) : conflicts
  const review = card && choices.length > 0
  const physicalOnly = reviewed || card?.documents.some(d => d.uncertainTime)
  const action = !card ? 'Подтвердить документ' : review ? 'Записать вывод' : card.proposal ? 'Провести корректировку'
    : release ? 'Снять блокировку спора' : undefined

  async function confirm(row: Measurement, data: FormData) {
    const field = (name: string) => String(data.get(name) ?? '').trim()
    const reason = field('reason')
    if (!reason || (review && (!field('checks') || !field('quality')))) throw Error('Заполните основание и результаты проверки')
    const { reservationId } = row.payload
    const base = { envelopeVersion: 1, eventId: crypto.randomUUID(), files: [], authorId: list?.authorId,
      versionId: row.versionId, startAuthorizationId: row.startAuthorizationId, occurredAt: new Date().toISOString() }
    function command(type: string, dependency: string, payload: object, physicalActionId?: string) {
      return { ...base, type, dependencies: [dependency], physicalActionId, payload: { ...payload, reason } }
    }
    let body
    if (!card) body = command('reserve_reconciled', row.eventId, { ...row.payload, stage: 'acknowledged' })
    else if (review && row.ack) {
      const source = conflicts.find(d => d.eventId === field('source'))!
      body = command('conflict_reviewed', row.ack, { reservationId, conflictId: source.eventId,
        evidence: { measurementId: card.measurement, drawId: card.draw, physicalActionId: source.physicalActionId,
          snapshot: card.snapshot, checks: field('checks'), qualityAndTraceability: field('quality'), inclusion: field('inclusion') } })
    } else if (card.proposal) {
      const proposal = card.proposal
      body = command('accounting_adjusted', proposal.reviewEventId, proposal,
        conflicts.find(d => d.eventId === proposal.conflictId)!.physicalActionId)
    } else if (release) body = command('reserve_released', posted.eventId, {
      reservationId, reconciliationEventId: row.ack, conflictId: posted.payload.conflictId,
      snapshot: card.snapshot, accountingOnly: true, sources: [...card.documents.map(d => d.eventId), ...card.confirmations],
      variants: card.documents.flatMap(d => d.variants.map(v => v.id)),
    })
    else return
    const signal = current.current?.signal
    if (!signal || signal.aborted) return
    try {
      const result = await request<{ eventId: string; processingStatus: string }>('/sync/events', { method: 'POST', csrf, body, signal })
      if (result.eventId !== base.eventId || result.processingStatus !== 'applied') throw Error('Проверьте статус документа')
    } finally {
      if (!signal.aborted) await load(row.eventId)
    }
  }

  return <section className="card reconciliation">
    <div className="record-heading"><h1>Сверка резерва</h1>
      <button disabled={busy} onClick={() => run(() => load(selected?.eventId))}>Обновить сверки</button></div>
    {list?.records.length === 0 && <p>Документов пока нет</p>}
    <div className="actions">{list?.records.map(r => <button key={r.eventId} disabled={busy}
      className={selected === r ? 'selected' : 'secondary'} onClick={() => run(() => load(r.eventId))}>
      {r.ack ? 'Карточка' : 'Новый замер'} · ПЗ-{r.orderNumber} · {r.stage} · {r.packageCode} · {r.occurredAt}</button>)}</div>
    {selected && <article key={card?.snapshot ?? selected.eventId}>
      <h2>Замер {selected.payload.actualRemaining} {selected.payload.unit} · по учёту {selected.payload.physicalQuantity}
        {' '}· резерв {selected.payload.reservedRemaining}</h2>
      <p>ПЗ-{selected.orderNumber} · версия {selected.versionId}</p>
      <p>Партия {selected.lotNumber} · упаковка {selected.packageCode}</p>
      <p>Исходный расход {selected.quantity} {selected.payload.unit} · {selected.draw}</p>
      <p>{selected.payload.reason}</p>
      <p>Мастер {selected.authorId} · операция {selected.operation} · резерв {selected.payload.reservationId}</p>
      {detail && <Evidence {...detail} />}
      {released && card?.holds.some(h => h.reason === 'reserve_dispute') &&
        <p>Спор открыт повторно. Доступность заблокирована. Предыдущее снятие блокировки {card.priorReleaseId}</p>}
      {card?.proposal && <><h2>Расчёт сервера</h2><Amounts spec={card.proposal.spec} /></>}
      {!card && <p>Подтверждение документа не меняет остатки.</p>}
      {action ? <form onSubmit={e => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        if (!busy) void run(() => confirm(selected, data))
      }}>
        {review && <>
          <label>Поздний расход<select required name="source"><option value="">Выберите оригинал</option>
            {choices.map(d => <option key={d.eventId} value={d.eventId}>{d.payload.quantity} · {d.eventId}</option>)}</select></label>
          <label>Проверки и доказательства<textarea required name="checks" maxLength={2000}/></label>
          <label>Качество и прослеживаемость<textarea required name="quality" maxLength={1000}/></label>
          <label>Вывод<select required name="inclusion"><option value="">Выберите вывод</option>
            {[...conclusions].filter(([key]) => !physicalOnly || key === 'physical_check_required').map(([key, text]) => <option key={key} value={key}>{text}</option>)}</select></label>
        </>}
        <label>Основание<textarea required name="reason" maxLength={1000}/></label>
        <label className="checkbox"><input type="checkbox" required/>{release
          ? 'Ошибка исключительно учётная. Влияние на качество и прослеживаемость исключено. Резерв сохраняется.'
          : 'Проверены документы и значения'}</label>
        <button disabled={busy}>{action}</button>
      </form> : <p>{released ? 'Решение сохранено. Проверяйте текущие ограничения склада.'
        : reviewed ? 'Дальнейшие действия по этому снимку недоступны.' : 'Нет поздних расходов для разбора.'}</p>}
    </article>}
  </section>
}
