import { useEffect, useState } from 'react'
import { request, RequestError } from '../api'

type Check = {
  criterion: { field: string; mixingIndicator: string; method: string; comparison: 'min' | 'max' | 'equal'; value: string; unit: string }
  value: string; authorId: string; measurementId: string; correctionId: string | null; passed: boolean
}
type Output = {
  source: { versionId: string; resultEventId: string; closeEventId: string; outputLotId: string; handlingUnitId: string }
  positionId: string; operationId: string; name: string; sku: string; lotNumber: string; packageCode: string
  packageKind: string; quantity: string; unit: string; holds: string[]; checks: Check[]
}
type Review = { authorId: string; deviceId: null; outputs: Output[] }
type Pending = Pick<Output, 'positionId' | 'operationId' | 'quantity' | 'unit'> & {
  key: string; body: Output['source'] & { conclusion: string; reason: string }
}
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const labels = { positive: 'Допустить', negative: 'Отклонить' }
const storage = (actor: string) => 'production-quality:' + actor

function valid(row: Output) {
  return [row.operationId, row.positionId, row.source.versionId, row.source.closeEventId, row.source.resultEventId,
    row.source.outputLotId, row.source.handlingUnitId].every(id => uuid.test(id)) &&
    row.holds.includes('production_pending') && row.quantity && row.unit && row.name && row.sku &&
    row.lotNumber && row.packageCode && row.packageKind && row.checks.length > 0 &&
    row.checks.every(({ criterion: c, measurementId, authorId, value, passed }) =>
      uuid.test(measurementId) && uuid.test(authorId) && typeof passed === 'boolean' && value &&
      c.field && c.method && c.value && c.unit && ['min', 'max', 'equal'].includes(c.comparison) &&
      ['density', 'viscosity', 'grind_fineness', 'dry_solids_fraction'].includes(c.mixingIndicator))
}

export function ProductionQuality({ csrf }: { csrf: string }) {
  const [review, show] = useState<Review>()
  const [pending, save] = useState<Pending>()
  const [message, report] = useState('')
  const [busy, lock] = useState(false)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    lock(true)
    request<Review>('/production-quality', { cache: 'no-store', csrf, signal }).then(data => {
      if (signal.aborted) return
      if (!uuid.test(data.authorId) || data.deviceId !== null) throw Error()
      const original = sessionStorage.getItem(storage(data.authorId))
      if (original) save(JSON.parse(original))
      else if (!data.outputs.every(valid)) throw Error()
      show(data)
    }).catch(() => { if (!signal.aborted) report('Не удалось проверить выходы. Обновите список.') })
      .finally(() => { if (!signal.aborted) lock(false) })
    return () => controller.abort()
  }, [csrf, revision])

  async function send(command: Pending) {
    if (!review || busy) return
    const { authorId } = review
    const name = storage(authorId)
    const { operationId, key, body, quantity, unit, positionId } = command
    lock(true)
    report('')
    try {
      const original = JSON.stringify(command)
      const saved = sessionStorage.getItem(name)
      if (saved && original !== saved) throw Error()
      sessionStorage.setItem(name, original)
      save(command)
      const ack = await request<Record<string, string | null>>('/operations/' + operationId + '/production-quality',
        { method: 'POST', body, csrf, idempotencyKey: key, signal: AbortSignal.timeout(15000) })
      if (!uuid.test(ack.eventId ?? '') || ack.deviceId !== null ||
          !Object.entries({ ...body, requestId: key, authorId, operationId, positionId, quantity, unit })
            .every(([field, value]) => ack[field] === value)) throw Error()
      sessionStorage.removeItem(name)
      save(undefined)
      show(undefined)
      report('Решение подтверждено сервером · ' + ack.eventId)
    } catch (error) {
      if (error instanceof RequestError && [400, 409].includes(error.status)) {
        sessionStorage.removeItem(name)
        save(undefined)
        show(undefined)
        report(error.message + '. Обновите список.')
      } else report('Нет квитанции ОТК. Проверьте соединение и сеанс.')
    } finally { lock(false) }
  }

  return <section><h2>Производственный контроль</h2>
    {message && <p role="status">{message}</p>}
    <button disabled={busy} onClick={() => { show(undefined); save(undefined); report(''); refresh(n => n + 1) }}>Обновить выходы</button>
    {review && (pending ? <p>Нет подтверждения · запрос {pending.key}
      <button disabled={busy} onClick={() => void send(pending)}>Повторить исходное решение</button></p>
      : review.outputs.length === 0 ? <p>Нет доступных выходов для решения</p>
        : review.outputs.map(row => <form key={row.positionId} onSubmit={event => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          const conclusion = fields.get('conclusion') as keyof typeof labels
          const reason = String(fields.get('reason') ?? '').trim()
          if (!reason) return report('Укажите основание решения')
          if (window.confirm(labels[conclusion] + ' всю партию ' + row.lotNumber + ' · ' + row.quantity + ' ' + row.unit + '?\n' + reason)) {
            const { positionId, operationId, quantity, unit } = row
            void send({ positionId, operationId, quantity, unit, key: crypto.randomUUID(), body: { ...row.source, conclusion, reason } })
          }
        }}>
          <fieldset disabled={busy}><legend>{row.sku} · {row.name} · {row.quantity} {row.unit}</legend>
            <p>Партия {row.lotNumber} · {row.packageKind} {row.packageCode} · версия ПЗ {row.source.versionId}</p>
            <p>Ожидает ОТК · {row.holds.join(', ')}. Другие ограничения сохраняются.</p>
            {row.checks.map(({ criterion: c, authorId, measurementId, correctionId, value, passed }, i) =>
              <p key={i}>{c.field} · {c.mixingIndicator} · {c.method} · {c.comparison} {c.value} {c.unit}<br/>
                Факт {value} {c.unit} · {passed ? 'Соответствует' : 'Не соответствует'}<br/>
                Автор {authorId} · замер {measurementId}{correctionId && ' · исправление ' + correctionId}</p>)}
            <label>Заключение<select required name="conclusion"><option value="">Выберите решение</option>
              {Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <label>Основание решения<input name="reason" required maxLength={800}/></label>
            <button>Проверить решение</button>
          </fieldset>
        </form>))}
  </section>
}
