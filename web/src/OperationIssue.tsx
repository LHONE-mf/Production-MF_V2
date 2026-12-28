import { useEffect, useRef, useState } from 'react'
import { MixingMeasurements } from './mixing/MixingMeasurements'
import { request } from './api'
import { requireChiefSession } from './OperationAssignment'

export type ConfirmedRoute = {
  versionId: string
  mixingOperation?: { operationId: string; workshopId: string; closed?: true }
  operations: { operationId: string; workshopId: string; stage: string; predecessorIds: string[] }[]
}

export function OperationIssue({ csrf, orderId, route, disabled, onIssued }: {
  csrf: string; orderId: string; route: ConfirmedRoute; disabled: boolean; onIssued: (workshopId: string) => void
}) {
  const [scope, setScope] = useState<{ workshops: Map<string, string>; issued: Set<string> }>()
  const [closed, setClosed] = useState(route.mixingOperation?.closed === true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState('')
  const lifetime = useRef<AbortController>(undefined)
  const keys = useRef(new Map<string, string>())
  const sending = useRef(false)
  const [roots] = useState(() => route.operations.filter(operation => operation.predecessorIds.length === 0))

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    const { signal } = controller
    async function load() {
      try {
        const allowed = await request<{ workshopId: string; code: string }[]>('/workshops', { signal })
        const workshops = new Map(allowed.map(workshop => [workshop.workshopId, workshop.code]))
        const locations = [...new Set(roots.map(operation => operation.workshopId))].filter(id => workshops.has(id))
        const rows = await Promise.all(locations.map(workshopId => request<{ operationId: string }[]>(
          '/operations?' + new URLSearchParams({ workshopId, orderId }), { signal })))
        await requireChiefSession(csrf, signal)
        if (!signal.aborted) setScope({ workshops, issued: new Set(rows.flat().map(row => row.operationId)) })
      } catch (problem) {
        if (!signal.aborted) setError(problem instanceof Error ? problem.message : 'Не удалось загрузить состояние выдачи.')
      }
    }
    void load()
    return () => controller.abort()
  }, [csrf, orderId, roots])

  async function issue(operationId: string) {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || !scope || scope.issued.has(operationId) || sending.current || disabled) return
    const key = keys.current.get(operationId) ?? crypto.randomUUID()
    keys.current.set(operationId, key)
    sending.current = true
    setBusy(true)
    setError('')
    setReceipt('')
    try {
      await requireChiefSession(csrf, signal)
      const confirmation = await request<{ workshopId: string }>('/production-orders/' + orderId + '/operations/' + operationId + '/issue', {
        method: 'PUT', csrf, body: { baseVersionId: route.versionId }, idempotencyKey: key, signal,
      })
      await requireChiefSession(csrf, signal)
      if (signal.aborted) return
      setScope({ ...scope, issued: new Set([...scope.issued, operationId]) })
      setReceipt('Выдача подтверждена сервером. Операция доступна в очереди участка.')
      onIssued(confirmation.workshopId)
    } catch (problem) {
      if (!signal.aborted) setError(problem instanceof Error ? problem.message : 'Не удалось подтвердить выдачу.')
    } finally {
      sending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  return <section className="inline-form" aria-label="Подтверждённый маршрут">
    <h3>Подтверждённый маршрут</h3>
    {error && <p role="alert" className="feedback error">{error}</p>}
    {receipt && <p role="status">{receipt}</p>}
    {!scope && !error && <p role="status">Загрузка состояния выдачи…</p>}
    {scope && <ul className="records">{roots.map(operation => {
      const workshop = scope.workshops.get(operation.workshopId)
      const mixing = route.mixingOperation?.operationId === operation.operationId &&
        route.mixingOperation.workshopId === operation.workshopId
      return <li key={operation.operationId}>
        <p>{operation.stage}{workshop && ' · ' + workshop}</p>
        {mixing && closed ? <p>Замес закрыт</p> : scope.issued.has(operation.operationId) ? <p>Выдано участку</p> : workshop
          ? <button type="button" disabled={busy || disabled} onClick={() => void issue(operation.operationId)}>Выдать участку</button>
          : <p>Участок недоступен</p>}
        {!disabled && workshop && mixing && (closed || scope.issued.has(operation.operationId)) &&
          <MixingMeasurements csrf={csrf} operationId={operation.operationId} versionId={route.versionId}
            onClosed={movement => {
              setClosed(true)
              setReceipt('Приход подтверждён сервером · ' + movement)
              onIssued(operation.workshopId)
            }} />}
      </li>
    })}</ul>}
  </section>
}
