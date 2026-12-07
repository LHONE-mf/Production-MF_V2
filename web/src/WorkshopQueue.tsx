import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RequestError, request } from './api'
import { OperationAssignment, requireChiefSession } from './OperationAssignment'

type Workshop = { workshopId: string; code: string }
type QueueEntry = { operationId: string; orderId: string; stage: string }
type View = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; entries: QueueEntry[] }

const accessError = 'Доступ к очереди участка потерян. Войдите заново или выберите доступный участок.'

export function WorkshopQueue({ csrf, orders, issued }: { csrf: string; issued?: { workshopId: string }; orders?: { orderId: string; number: string }[] }) {
  const [workshops, setWorkshops] = useState<Workshop[]>([])
  const [selected, setSelected] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [choice, setChoice] = useState<QueueEntry>()
  const [view, setView] = useState<View>({ status: 'loading' })
  const active = useRef<AbortController>(undefined)

  useLayoutEffect(() => {
    if (!issued) return
    active.current?.abort()
    setView({ status: 'loading' })
    setSelected(issued.workshopId)
    setChoice(undefined)
    setRefresh(value => value + 1)
  }, [issued])

  useEffect(() => {
    async function load() {
      active.current?.abort()
      setView({ status: 'loading' })
      if (document.visibilityState === 'hidden') return

      const controller = new AbortController()
      active.current = controller
      const { signal } = controller
      try {
        const allowed = await request<Workshop[]>('/workshops', { signal })
        const workshop = selected || allowed[0]?.workshopId
        const available = !workshop || allowed.some(entry => entry.workshopId === workshop)
        const entries = workshop && available
          ? await request<QueueEntry[]>('/operations?' + new URLSearchParams({ workshopId: workshop }), { signal })
          : []
        await requireChiefSession(csrf, signal)
        if (signal.aborted) return
        setWorkshops(allowed)
        setChoice(current => entries.some(entry => entry.operationId === current?.operationId) ? current : undefined)
        setView(available ? { status: 'ready', entries } : { status: 'error', message: accessError })
      } catch (error) {
        if (signal.aborted) return
        const denied = error instanceof RequestError && [401, 403, 404].includes(error.status)
        if (denied) setWorkshops([])
        setChoice(undefined)
        setView({ status: 'error', message: denied ? accessError : 'Не удалось загрузить очередь участка.' })
      }
    }

    void load()
    window.addEventListener('focus', load)
    document.addEventListener('visibilitychange', load)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, 30_000)
    return () => {
      active.current?.abort()
      window.removeEventListener('focus', load)
      document.removeEventListener('visibilitychange', load)
      window.clearInterval(timer)
    }
  }, [csrf, selected, refresh])

  const orderNumbers = new Map(orders?.map(order => [order.orderId, order.number]))
  const workshop = selected || workshops[0]?.workshopId

  return <section className="inline-form" aria-labelledby="workshop-queue-title">
    <h2 id="workshop-queue-title">Очередь участка</h2>
    <p>Выданные операции. Выдача не разрешает запуск.</p>
    {workshops.length > 0 && <label>Участок
      <select value={workshop} onChange={event => {
        active.current?.abort()
        setView({ status: 'loading' })
        setSelected(event.target.value)
        setChoice(undefined)
      }}>
        {selected && !workshops.some(entry => entry.workshopId === selected) && <option value={selected} disabled>Участок недоступен</option>}
        {workshops.map(entry => <option key={entry.workshopId} value={entry.workshopId}>{entry.code}</option>)}
      </select>
    </label>}
    <div className="button-row">
      <button className="secondary" onClick={() => {
        active.current?.abort()
        setView({ status: 'loading' })
        setRefresh(value => value + 1)
      }}>Обновить очередь</button>
    </div>
    {view.status === 'loading' && <p role="status">Загрузка очереди…</p>}
    {view.status === 'error' && <p className="feedback error" role="alert">{view.message}</p>}
    {view.status === 'ready' && (workshops.length === 0
      ? <p role="status">Нет доступных участков.</p>
      : view.entries.length === 0
        ? <p role="status">На этот участок пока ничего не выдано.</p>
        : <ul className="records">{view.entries.map(entry => <li key={entry.operationId} className="record-heading">
          <div><strong>{entry.stage}</strong><p className="muted">{orderNumbers.get(entry.orderId) ?? <>ПЗ <code>{entry.orderId}</code></>}</p></div>
          <span className="badge">Выдано</span>
          <button type="button" className="secondary" onClick={() => setChoice(entry)}>Открыть назначение</button>
        </li>)}</ul>)}
    {choice && workshop && <OperationAssignment key={csrf + ':' + workshop + ':' + choice.operationId} csrf={csrf} operationId={choice.operationId}
      workshopId={workshop}
      label={[orderNumbers.get(choice.orderId), choice.stage].filter(Boolean).join(' · ')}
      available={view.status === 'ready'} close={() => setChoice(undefined)} />}
  </section>
}
