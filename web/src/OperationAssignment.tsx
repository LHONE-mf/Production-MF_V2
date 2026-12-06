import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { RequestError, request } from './api'

type Employee = { employeeId: string; name: string; role: string; workshopIds: string[]; blocked: boolean }

export async function requireChiefSession(csrf: string, signal: AbortSignal) {
  const session = await request<{ status: string; role: string; csrfToken: string }>('/auth/session', { signal })
  if (session.status !== 'active' || session.role !== 'chief' || session.csrfToken !== csrf) {
    throw new RequestError(403, 'Доступ потерян. Войдите заново.')
  }
}

export function OperationAssignment({ csrf, operationId, workshopId, label, available, close }: {
  csrf: string; operationId: string; workshopId: string; label: string; available: boolean; close: () => void
}) {
  const [operators, setOperators] = useState<Employee[]>()
  const [error, setError] = useState('')
  const [kind, setKind] = useState<'individual' | 'crew'>('individual')
  const [operator, setOperator] = useState('')
  const [members, setMembers] = useState<string[]>([])
  const [responsible, setResponsible] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const lifetime = useRef<AbortController>(undefined)
  const pending = useRef<{ payload: string; key: string }>(undefined)
  const sending = useRef(false)
  const selected = operators?.filter(employee => members.includes(employee.employeeId)) ?? []
  const complete = kind === 'crew' ? selected.length >= 2 : Boolean(operators?.some(employee => employee.employeeId === operator))

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    const { signal } = controller
    async function load() {
      try {
        const employees = await request<Employee[]>('/employees', { signal })
        await requireChiefSession(csrf, signal)
        if (!signal.aborted) setOperators(employees.filter(employee =>
          employee.role === 'operator' && !employee.blocked && employee.workshopIds.includes(workshopId)))
      } catch (problem) {
        if (!signal.aborted) setError(problem instanceof Error ? problem.message : 'Не удалось загрузить операторов.')
      }
    }
    void load()
    return () => controller.abort()
  }, [csrf, workshopId])

  async function assign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = lifetime.current?.signal
    if (!available || !signal || signal.aborted || sending.current || !complete || !reason.trim()) return
    const body = kind === 'crew'
      ? { employeeIds: selected.map(employee => employee.employeeId).sort(),
        ...(selected.some(employee => employee.employeeId === responsible) ? { responsibleEmployeeId: responsible } : {}),
        reason: reason.trim() }
      : { employeeId: operator, reason: reason.trim() }
    const payload = JSON.stringify(body)
    if (pending.current?.payload !== payload) pending.current = { payload, key: crypto.randomUUID() }
    sending.current = true
    setBusy(true)
    setError('')
    try {
      await requireChiefSession(csrf, signal)
      if (signal.aborted) return
      await request('/operations/' + operationId + '/assignment', {
        method: 'POST', csrf, body, idempotencyKey: pending.current.key, signal,
      })
      await requireChiefSession(csrf, signal)
      if (!signal.aborted) setSaved(true)
    } catch (problem) {
      if (!signal.aborted) setError(problem instanceof Error ? problem.message : 'Не удалось подтвердить назначение.')
    } finally {
      sending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  return <form className="inline-form" onSubmit={event => void assign(event)} aria-label="Первичное назначение">
    <strong>{label}</strong>
    {error && <p role="alert" className="feedback error">{error}</p>}
    {saved ? <p role="status">Назначение подтверждено сервером.</p> : <>
      {!operators && !error && <p role="status">Загрузка операторов участка…</p>}
      {operators?.length === 0 && <p>На участке нет действующих операторов.</p>}
      {operators && operators.length > 0 && <>
        <label>Кого назначить<select value={kind} disabled={busy || !available}
          onChange={event => setKind(event.target.value === 'crew' ? 'crew' : 'individual')}>
          <option value="individual">Одного оператора</option>
          <option value="crew">Бригаду</option>
        </select></label>
        {kind === 'individual' ? <label>Оператор<select required value={operator} disabled={busy || !available} onChange={event => setOperator(event.target.value)}>
          <option value="">Выберите оператора</option>
          {operators.map(employee => <option key={employee.employeeId} value={employee.employeeId}>{employee.name}</option>)}
        </select></label> : <>
          <fieldset disabled={busy || !available}>
            <legend>Участники бригады (не менее двух)</legend>
            {operators.map(employee => <label key={employee.employeeId} className="checkbox">
              <input type="checkbox" checked={members.includes(employee.employeeId)} onChange={event => {
                const checked = event.target.checked
                setMembers(current => checked ? [...current, employee.employeeId] : current.filter(id => id !== employee.employeeId))
                if (!checked && responsible === employee.employeeId) setResponsible('')
              }} />
              {employee.name}
            </label>)}
          </fieldset>
          <label>Ответственный (необязательно)<select value={responsible} disabled={busy || !available || selected.length === 0}
            onChange={event => setResponsible(event.target.value)}>
            <option value="">Без ответственного</option>
            {selected.map(employee => <option key={employee.employeeId} value={employee.employeeId}>{employee.name}</option>)}
          </select></label>
        </>}
        <label>Причина назначения<textarea required maxLength={500} value={reason} disabled={busy || !available}
          onChange={event => setReason(event.target.value)} /></label>
        <button type="submit" disabled={busy || !available || !complete || !reason.trim()}>
          {busy ? 'Назначение…' : 'Подтвердить назначение'}
        </button>
      </>}
    </>}
    <button type="button" className="secondary" onClick={close}>Закрыть назначение</button>
  </form>
}
