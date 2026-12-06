import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { request } from './api'
import { requireChiefSession } from './OperationAssignment'
import { StageDependenciesSummary } from './StageDependencies'
import type { StageDependency } from './StageDependencies'

type Workshop = { workshopId: string; code: string }
type OrderState = { status: string; currentVersionId: string; approvedVersionId: string | null; routeConfirmation?: { versionId: string } }

export function RouteConfirmation<T extends OrderState>({ csrf, orderId, versionId, stages, dependencies, disabled, onConfirmed }: {
  csrf: string; orderId: string; versionId: string; stages: string[]; dependencies?: StageDependency[];
  disabled: boolean; onConfirmed: (order: T) => void
}) {
  const [workshops, setWorkshops] = useState<Workshop[]>()
  const [choices, setChoices] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const lifetime = useRef<AbortController>(undefined)
  const operationIds = useRef(new Map<string, string>())
  const pending = useRef<{ body: string; key: string }>(undefined)
  const sending = useRef(false)
  const orderPath = '/production-orders/' + orderId
  const explicit = dependencies !== undefined && stages.length > 0 && stages.every(Boolean) &&
    dependencies.every(edge => stages.includes(edge.predecessor ?? '') && stages.includes(edge.successor ?? ''))

  useEffect(() => {
    if (!explicit) return
    const controller = new AbortController()
    lifetime.current = controller
    const { signal } = controller
    async function load() {
      try {
        const available = await request<Workshop[]>('/workshops', { signal })
        await requireChiefSession(csrf, signal)
        if (!signal.aborted) setWorkshops(available)
      } catch (problem) {
        if (!signal.aborted) setError(problem instanceof Error ? problem.message : 'Не удалось загрузить участки.')
      }
    }
    void load()
    return () => controller.abort()
  }, [csrf, explicit])

  const complete = stages.every(stage => workshops?.some(workshop => workshop.workshopId === choices[stage]))
  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || !explicit || !complete || disabled || sending.current) return
    for (const stage of stages) {
      if (!operationIds.current.has(stage)) operationIds.current.set(stage, crypto.randomUUID())
    }
    const body = {
      baseVersionId: versionId, selectedInputs: [],
      operations: stages.map(stage => ({
        operationId: operationIds.current.get(stage), stage, workshopId: choices[stage],
        predecessorIds: dependencies.filter(edge => edge.successor === stage).map(edge => operationIds.current.get(edge.predecessor!)),
      })),
    }
    const payload = JSON.stringify(body)
    if (pending.current?.body !== payload) pending.current = { body: payload, key: crypto.randomUUID() }
    sending.current = true
    setBusy(true)
    setError('')
    try {
      await requireChiefSession(csrf, signal)
      await request(orderPath + '/route', { method: 'PUT', csrf, body, idempotencyKey: pending.current.key, signal })
      const current = await request<T>(orderPath, { signal })
      await requireChiefSession(csrf, signal)
      if (signal.aborted) return
      if (current.status !== 'approved' || current.currentVersionId !== versionId ||
          current.approvedVersionId !== versionId || current.routeConfirmation?.versionId !== versionId) {
        setError('Версия ПЗ изменилась. Обновите карточку ПЗ.')
        return
      }
      onConfirmed(current)
    } catch (problem) {
      if (!signal.aborted) setError(problem instanceof Error ? problem.message : 'Не удалось подтвердить маршрут.')
    } finally {
      sending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  return <form className="inline-form" aria-label="Подтверждение маршрута" onSubmit={event => void confirm(event)}>
    <h3>Подтверждение маршрута</h3>
    <StageDependenciesSummary dependencies={dependencies} />
    {!explicit && <p>Для подтверждения нужна утверждённая версия с явными связями и стадиями.</p>}
    {explicit && workshops?.length === 0 && <p>Нет доступных участков.</p>}
    {explicit && workshops && workshops.length > 0 && stages.map(stage => <label key={stage}>{stage}
      <select required disabled={busy || disabled} value={choices[stage] ?? ''} onChange={event => {
        const workshopId = event.target.value
        setChoices(current => ({ ...current, [stage]: workshopId }))
      }}>
        <option value="">Выберите участок</option>
        {workshops.map(workshop => <option key={workshop.workshopId} value={workshop.workshopId}>{workshop.code}</option>)}
      </select>
    </label>)}
    {error && <p role="alert" className="feedback error">{error}</p>}
    {explicit && workshops && workshops.length > 0 &&
      <button disabled={busy || disabled || !complete}>{busy ? 'Подтверждение…' : 'Подтвердить маршрут'}</button>}
  </form>
}
