import { useLayoutEffect, useRef, useState } from 'react'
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
  const [pending, save] = useState<Pending[]>([])
  const [message, report] = useState('')
  const [busy, lock] = useState(false)
  const [revision, refresh] = useState(0)
  const lifetime = useRef<AbortSignal>(undefined)
  useLayoutEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    lifetime.current = signal
    const channel = new BroadcastChannel('mf-session-changed')
    function clear() {
      controller.abort()
      show(undefined)
      save([])
      lock(false)
      report('Обновите список для проверки полномочий.')
    }
    channel.onmessage = clear
    window.addEventListener('pagehide', clear)
    window.addEventListener('offline', clear)
    document.addEventListener('visibilitychange', clear)
    lock(true)
    request<Review>('/production-quality', { cache: 'no-store', csrf, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) }).then(data => {
      if (signal.aborted) return
      if (!uuid.test(data.authorId) || data.deviceId !== null) throw Error()
      if (!data.outputs.every(valid)) throw Error()
      const prefix = storage(data.authorId) + ':'
      save(Object.keys(sessionStorage).filter(key => key.startsWith(prefix))
        .map(key => JSON.parse(sessionStorage.getItem(key)!)))
      show(data)
    }).catch(() => { if (!signal.aborted) report('Не удалось проверить выходы. Обновите список.') })
      .finally(() => { if (!signal.aborted) lock(false) })
    return () => {
      controller.abort()
      channel.close()
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('offline', clear)
      document.removeEventListener('visibilitychange', clear)
    }
  }, [csrf, revision])

  async function send(command: Pending) {
    const active = lifetime.current
    if (!review || busy || !active || active.aborted) return
    const { authorId } = review
    const name = storage(authorId) + ':' + command.operationId
    const original = JSON.stringify(command)
    function finish() {
      if (sessionStorage.getItem(name) === original) sessionStorage.removeItem(name)
      show(undefined)
      save([])
    }
    const { operationId, key, body, quantity, unit, positionId } = command
    lock(true)
    report('')
    try {
      const saved = sessionStorage.getItem(name)
      if (saved && original !== saved) throw Error()
      sessionStorage.setItem(name, original)
      if (!saved) save(previous => [...previous, command])
      const ack = await request<Record<string, string | null>>('/operations/' + operationId + '/production-quality',
        { method: 'POST', body, csrf, idempotencyKey: key, signal: AbortSignal.any([active, AbortSignal.timeout(15000)]) })
      if (active.aborted) return
      if (!uuid.test(ack.eventId ?? '') || ack.deviceId !== null ||
          !Object.entries({ ...body, requestId: key, authorId, operationId, positionId, quantity, unit })
            .every(([field, value]) => ack[field] === value)) throw Error()
      finish()
      report('Решение подтверждено сервером · ' + ack.eventId)
    } catch (error) {
      if (active.aborted) return
      if (error instanceof RequestError && [400, 409].includes(error.status)) {
        finish()
        report(error.message + '. Обновите список.')
      } else report('Нет квитанции ОТК. Проверьте соединение и сеанс.')
    } finally { if (!active.aborted) lock(false) }
  }

  return <section><h2>Производственный контроль</h2>
    {message && <p role="status">{message}</p>}
    <button disabled={busy} onClick={() => { show(undefined); save([]); report(''); refresh(n => n + 1) }}>Обновить выходы</button>
    {review && pending.map(item => <p key={item.key}>Нет подтверждения · запрос {item.key}
      <button disabled={busy} onClick={() => void send(item)}>Повторить исходное решение</button></p>)}
    {review && !pending.length && !review.outputs.length && <p>Нет доступных выходов для решения</p>}
    {review?.outputs.filter(row => !pending.some(item => item.operationId === row.operationId)).map(row => <form key={row.positionId} onSubmit={event => {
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
        </form>)}
  </section>
}
