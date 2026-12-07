import { useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { RequestError, request } from './api'

type Employee = { employeeId: string; name: string; role: string; workshopIds: string[]; blocked: boolean }
type Assignment = { employeeId: string; revision: number } | { employeeIds: string[]; responsibleEmployeeId?: string; revision: number }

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
  const [current, setCurrent] = useState<Assignment | null>()
  const [currentNames, setCurrentNames] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [kind, setKind] = useState<'individual' | 'crew'>('individual')
  const [operator, setOperator] = useState('')
  const [outgoing, setOutgoing] = useState('')
  const [members, setMembers] = useState<string[]>([])
  const [responsible, setResponsible] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const lifetime = useRef<AbortController>(undefined)
  const pending = useRef<{ payload: string; key: string }>(undefined)
  const sending = useRef(false)
  const path = '/operations/' + operationId + '/assignment'
  const individual = current && 'employeeId' in current ? current : undefined
  const crew = current && 'employeeIds' in current ? current : undefined
  const replaceable = crew?.employeeIds.filter(id => id !== crew.responsibleEmployeeId)
  const candidates = operators?.filter(employee => employee.employeeId !== individual?.employeeId &&
    !crew?.employeeIds.includes(employee.employeeId))
  const selected = operators?.filter(employee => members.includes(employee.employeeId)) ?? []
  const hasCandidate = candidates?.some(employee => employee.employeeId === operator)
  const complete = crew ? replaceable?.includes(outgoing) && hasCandidate
    : kind === 'crew' ? selected.length >= 2 : hasCandidate

  useLayoutEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    const { signal } = controller
    async function load() {
      try {
        const [employees, assignment] = await Promise.all([
          request<Employee[]>('/employees', { signal }),
          request<Assignment>(path, { signal }).catch(problem => {
            if (problem instanceof RequestError && problem.status === 404) return null
            throw problem
          }),
        ])
        await requireChiefSession(csrf, signal)
        if (signal.aborted) return
        const assignedIds = assignment ? ('employeeId' in assignment ? [assignment.employeeId] : assignment.employeeIds) : []
        setCurrentNames(Object.fromEntries(employees.filter(employee => assignedIds.includes(employee.employeeId))
          .map(employee => [employee.employeeId, employee.name])))
        setCurrent(assignment)
        setOperators(employees.filter(employee => employee.role === 'operator' && !employee.blocked && employee.workshopIds.includes(workshopId)))
      } catch (problem) {
        if (!signal.aborted) setError(problem instanceof Error ? problem.message : 'Не удалось загрузить операторов.')
      }
    }
    void load()
    return () => controller.abort()
  }, [csrf, path, workshopId])

  async function assign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = lifetime.current?.signal
    if (!available || !signal || signal.aborted || sending.current || current === undefined ||
        !complete || (current === null && !reason.trim())) return
    const body = crew ? { employeeIds: crew.employeeIds.map(id => id === outgoing ? operator : id).sort(), baseRevision: crew.revision }
      : individual ? { employeeId: operator, baseRevision: individual.revision } : kind === 'crew'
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
      await request(path, {
        method: current ? 'PATCH' : 'POST', csrf, body, idempotencyKey: pending.current.key, signal,
      })
      await requireChiefSession(csrf, signal)
      if (!signal.aborted) setSaved(true)
    } catch (problem) {
      if (!signal.aborted) setError(current && problem instanceof RequestError && problem.status === 409
        ? 'Назначение изменилось. Закройте форму и откройте её заново.'
        : problem instanceof Error ? problem.message : 'Не удалось подтвердить назначение.')
    } finally {
      sending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  const formLabel = crew ? 'Замена участника бригады' : individual ? 'Замена исполнителя' : 'Первичное назначение'
  return <form className="inline-form" onSubmit={event => void assign(event)} aria-label={formLabel}>
    <strong>{label}</strong>
    {error && <p role="alert" className="feedback error">{error}</p>}
    {saved ? <p role="status">{current ? 'Замена подтверждена сервером.' : 'Назначение подтверждено сервером.'}</p> : <>
      {!operators && !error && <p role="status">Загрузка назначения и операторов участка…</p>}
      {crew && <ul aria-label="Текущий состав бригады">{crew.employeeIds.map(id => <li key={id}>
        {currentNames[id] ?? 'Имя недоступно'}{id === crew.responsibleEmployeeId ? ' · Ответственный' : ''}
      </li>)}</ul>}
      {individual && <p>Текущий исполнитель: {currentNames[individual.employeeId] ?? 'Имя недоступно'}</p>}
      {current !== undefined && candidates?.length === 0 && <p>На участке нет доступных операторов для назначения.</p>}
      {current !== undefined && operators && candidates && candidates.length > 0 && <>
        {crew && <label>Кого заменить<select required value={outgoing} disabled={busy || !available}
          onChange={event => setOutgoing(event.target.value)}>
          <option value="">Выберите участника</option>
          {replaceable?.map(id => <option key={id} value={id}>{currentNames[id] ?? 'Имя недоступно'}</option>)}
        </select></label>}
        {current === null && <label>Кого назначить<select value={kind} disabled={busy || !available}
          onChange={event => setKind(event.target.value === 'crew' ? 'crew' : 'individual')}>
          <option value="individual">Одного оператора</option>
          <option value="crew">Бригаду</option>
        </select></label>}
        {current || kind === 'individual' ? <label>{current ? 'Новый оператор' : 'Оператор'}<select required value={operator} disabled={busy || !available} onChange={event => setOperator(event.target.value)}>
          <option value="">Выберите оператора</option>
          {candidates.map(employee => <option key={employee.employeeId} value={employee.employeeId}>{employee.name}</option>)}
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
        {current === null && <label>Причина назначения<textarea required maxLength={500} value={reason} disabled={busy || !available}
          onChange={event => setReason(event.target.value)} /></label>}
        <button type="submit" disabled={busy || !available || !complete || (current === null && !reason.trim())}>
          {busy ? 'Сохранение…' : current ? 'Подтвердить замену' : 'Подтвердить назначение'}
        </button>
      </>}
    </>}
    <button type="button" className="secondary" onClick={close}>Закрыть назначение</button>
  </form>
}
