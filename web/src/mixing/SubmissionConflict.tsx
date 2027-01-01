import { useState } from 'react'
import { request, RequestError } from '../api'

export type Conflict = {
  eventId: string; authorId: string; versionId: string; receivedAt: string; conflictId: string | null
  original?: string; hash?: string; reviewHash?: string
  transition?: { proposalId: string; effectiveAt: string; eventId: string }
  ack?: { eventId: string; authorId: string; completed: string; reason: string; receivedAt: string
    diff: { before: string; after: string; field: string } }
  materials?: { eventId: string; observation: { lotId?: string; quantity?: string; unit: string
    lossObserved?: string; actualRemaining?: string; handlingUnitId: string } }[]
}

export function SubmissionConflict({ row, operation, csrf, reasons, refresh }: {
  row: Conflict; operation: string; csrf: string; reasons: Map<string, string>; refresh: () => void
}) {
  const { conflictId, reviewHash, ack, transition, materials } = row
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <section style={{ overflowWrap: 'anywhere' }}>
    <h4>Конфликт передачи версии {row.versionId} · закрытие заблокировано</h4>
    <p>{row.eventId} · Автор {row.authorId} · Получено {row.receivedAt}</p>
    {conflictId && reviewHash && ack && transition && materials && row.original ? <>
      <details><summary>Подписанный оригинал v1</summary>{row.original}<p>SHA-256 {row.hash}</p></details>
      <p>Переход {row.versionId} → {transition.proposalId} · {transition.effectiveAt} · {transition.eventId}</p>
      <p>{ack.diff.field === 'viscosityTarget' ? 'Целевая вязкость' : 'Инструкция следующей стадии'} · {ack.diff.before} → {ack.diff.after}</p>
      <p>Подтверждение оператора {ack.authorId} · {ack.receivedAt} · {ack.eventId}</p>
      <p>Причина — {ack.reason}. Выполнено — {ack.completed}</p>
      {materials.map(({ eventId, observation: m }) => <p key={eventId}>
        {m.lotId ? 'Партия ' + m.lotId + ' · расход ' + m.quantity + ' · потери ' + m.lossObserved :
          'Подтверждённый остаток ' + m.actualRemaining} {m.unit} · Упаковка {m.handlingUnitId} · {eventId}
      </p>)}
      <form onSubmit={async event => {
        event.preventDefault()
        event.stopPropagation()
        const reason = String(new FormData(event.currentTarget).get('reason')).trim()
        if (!reason || busy) return
        setBusy(true)
        try {
          await request('/operations/' + operation + '/submission-resolutions', {
            method: 'POST', csrf, idempotent: true, body: { conflictId, reviewHash, reason, decision: 'resolve' },
          })
          reasons.delete(reviewHash)
          refresh()
        } catch (problem) {
          setError(problem instanceof RequestError ? problem.message : 'Ответ не получен. Обновите журнал и проверьте решение.')
          setBusy(false)
        }
      }}>
        <label>Основание решения<textarea name="reason" maxLength={1000} required
          defaultValue={reasons.get(reviewHash)} onChange={event => reasons.set(reviewHash, event.target.value)} /></label>
        <label><input type="checkbox" required /> Сверил оригинал v1, переход и факты замеса. Материал и измерения не вызывают вопросов.</label>
        <button disabled={busy}>Разрешить этот конфликт</button>
        {error && <p role="alert">{error}</p>}
      </form>
    </> : <p>Недостаточно проверенных данных для решения.</p>}
  </section>
}

export type Resolution = Conflict & { chief: string; reason: string; decidedAt: string }

export function ResolutionHistory({ rows }: { rows?: Resolution[] }) {
  return rows?.map(row => <details key={row.eventId} style={{ overflowWrap: 'anywhere' }}>
    <summary>Конфликт разрешён · {row.eventId} · Начальник {row.chief} · {row.decidedAt} · {row.reason}</summary>
    <p>Оригинал v1 · {row.original}</p><p>SHA-256 {row.hash}</p>
  </details>)
}
