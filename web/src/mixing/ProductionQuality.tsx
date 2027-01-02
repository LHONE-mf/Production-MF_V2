import { DensityHistory, type Density } from './DensityHistory'
import { useLayoutEffect, useRef, useState } from 'react'
import { request, RequestError } from '../api'

type Check = {
  criterion: { field: string; mixingIndicator: string; method: string; comparison: 'min' | 'max' | 'equal'; value: string; unit: string }
  value: string; authorId: string; measurementId: string; correctionId: string | null; passed: boolean
}
type Step = { eventId: string; at: string; hash: string; body: {
  action?: 'prepare' | 'approve' | 'measure' | 'decide'; authorId: string; reason: string
  occurredAt?: string; value?: string; passed?: boolean; conclusion?: 'positive' | 'negative'
} }
type Output = {
  density?: Density
  history?: Step[]
  source: { versionId: string; resultEventId: string; closeEventId: string; outputLotId: string; handlingUnitId: string }
  positionId: string; operationId: string; name: string; sku: string; lotNumber: string; packageCode: string
  packageKind: string; quantity: string; unit: string; holds: string[]; checks: Check[]
}
type Review = { authorId: string; deviceId: null; outputs: Output[] }
type Pending = Pick<Output, 'positionId' | 'operationId' | 'quantity' | 'unit'> & {
  key: string; body: Record<string, string>
}
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const labels = { positive: 'Допустить', negative: 'Отклонить' }
const storage = (actor: string) => 'production-quality:' + actor

function valid(row: Output, repeat: boolean) {
  if (repeat) {
    if (!row.history?.length || row.history[0].body.conclusion !== 'negative' || row.checks.length !== 1 ||
        !row.history.every(step => uuid.test(step.eventId) && uuid.test(step.body.authorId) && /^[a-f0-9]{64}$/.test(step.hash))) return false
  } else if (!row.holds.includes('production_pending')) return false
  return [row.operationId, row.positionId, row.source.versionId, row.source.closeEventId, row.source.resultEventId,
    row.source.outputLotId, row.source.handlingUnitId].every(id => uuid.test(id)) &&
    row.quantity && row.unit && row.name && row.sku &&
    row.lotNumber && row.packageCode && row.packageKind && row.checks.length > 0 &&
    row.checks.every(({ criterion: c, measurementId, authorId, value, passed }) =>
      uuid.test(measurementId) && uuid.test(authorId) && typeof passed === 'boolean' && value &&
      c.field && c.method && c.value && c.unit && ['min', 'max', 'equal'].includes(c.comparison) &&
      ['density', 'viscosity', 'grind_fineness', 'dry_solids_fraction'].includes(c.mixingIndicator))
}

const repeatPath = '/production-quality/rechecks'
export function ProductionQuality({ csrf, repeatRole, density }: { csrf: string; repeatRole?: string; density?: boolean }) {
  const prefixFor = (id: string) => storage(id) + (density ? '-density:' : repeatRole ? '-repeat:' : ':')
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
    request<Review>(density ? '/production-quality/density' : repeatRole ? repeatPath : '/production-quality', { cache: 'no-store', csrf, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) }).then(data => {
      if (signal.aborted) return
      if (!uuid.test(data.authorId) || data.deviceId !== null) throw Error()
      if (!data.outputs.every(row => valid(row, !!repeatRole))) throw Error()
      const prefix = prefixFor(data.authorId)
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
  }, [csrf, revision, repeatRole, density])

  async function send(command: Pending) {
    const active = lifetime.current
    if (!review || busy || !active || active.aborted) return
    const { authorId } = review
    const name = prefixFor(authorId) + command.operationId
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
      const ack = await request<Record<string, string | null>>(repeatRole ? repeatPath : '/operations/' + operationId + (density ? '/density' : '/production-quality'),
        { method: 'POST', body, csrf, idempotencyKey: key, signal: AbortSignal.any([active, AbortSignal.timeout(15000)]) })
      if (active.aborted) return
      if (!uuid.test(ack.eventId ?? '') || ack.deviceId !== null ||
          !Object.entries({ ...body, requestId: key, authorId, operationId, positionId, quantity, unit })
            .every(([field, value]) => ack[field] === value)) throw Error()
      finish()
      report((density ? 'Правка утверждена. Требуется отдельное заключение ОТК · ' : repeatRole ? 'Запись подтверждена сервером · ' : 'Решение подтверждено сервером · ') + ack.eventId)
    } catch (error) {
      if (active.aborted) return
      if (error instanceof RequestError && [400, 409].includes(error.status)) {
        finish()
        report(error.message + '. Обновите список.')
      } else report('Нет квитанции ОТК. Проверьте соединение и сеанс.')
    } finally { if (!active.aborted) lock(false) }
  }

  return <section><h2>{density ? 'Исправления плотности' : repeatRole ? 'Повторный контроль' : 'Производственный контроль'}</h2>
    {message && <p role="status">{message}</p>}
    <button disabled={busy} onClick={() => { show(undefined); save([]); report(''); refresh(n => n + 1) }}>Обновить выходы</button>
    {review && pending.map(item => <p key={item.key}>Нет подтверждения · запрос {item.key}
      <button disabled={busy} onClick={() => void send(item)}>{repeatRole ? 'Повторить исходную команду' : 'Повторить исходное решение'}</button></p>)}
    {review && !pending.length && !review.outputs.length && <p>Нет доступных выходов для решения</p>}
    {review?.outputs.filter(row => !pending.some(item => item.operationId === row.operationId)).map(row => repeatRole
      ? <Repeat key={row.positionId} row={row} role={repeatRole} busy={busy} send={send}/>
      : density ? <DensityReview key={row.positionId} row={row} busy={busy} send={send}/>
      : <form key={row.positionId} onSubmit={event => {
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
            {row.density && <DensityHistory density={row.density!}/>}
            <label>Заключение<select required name="conclusion"><option value="">Выберите решение</option>
              {Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <label>Основание решения<input name="reason" required maxLength={800}/></label>
            <button>Проверить решение</button>
          </fieldset>
        </form>)}
  </section>
}

const actions = { prepare: 'Программа', approve: 'Утверждение', measure: 'Результат', decide: 'Решение' }

function Repeat({ row, role, busy, send }: { row: Output; role: string; busy: boolean; send: (command: Pending) => void }) {
  const { positionId, operationId, quantity, unit, history } = row
  if (!history?.length) return null
  const previous = history.at(-1)!
  const last = previous.body
  const { criterion: c, value } = row.checks[0]
  const decision = role !== 'technologist'
  const edit = last.conclusion === 'negative' || last.action === 'prepare'
  const measure = last.action === 'approve' && role === 'qa'
  const decide = last.action === 'measure' && decision
  return <form onSubmit={event => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') as keyof typeof actions
    const reason = String(fields.get('reason') ?? '').trim()
    if (!action || !reason) return
    const body: Record<string, string> = { decisionId: history[0].eventId, previousId: previous.eventId, scope: 'full', action, reason }
    if (measure) {
      body.value = String(fields.get('value'))
      body.occurredAt = new Date(String(fields.get('occurredAt'))).toISOString()
    }
    if (decide) body.conclusion = String(fields.get('conclusion'))
    if (window.confirm(actions[action] + ' · ' + row.lotNumber + ' · ' + quantity + ' ' + unit + '\n' +
        (decide ? labels[body.conclusion as keyof typeof labels] + ' · ' : '') + reason)) {
      send({ positionId, operationId, quantity, unit, key: crypto.randomUUID(), body })
    }
  }}>
    <fieldset disabled={busy}><legend>{row.sku} · {row.name} · партия {row.lotNumber} · {row.packageCode}</legend>
      <p>Сплошной контроль всей упаковки · {quantity} {unit} · ПЗ {row.source.versionId}</p>
      <p>{c.field} · {c.mixingIndicator} · {c.method} · {c.comparison} {c.value} {c.unit} · исходный факт {value} {c.unit}</p>
      <p>Ограничения ОТК · {row.holds.join(', ') || 'нет'}. Склад проверяет доступность отдельно.</p>
      <ol>{history.map(({ eventId, body, at }) => <li key={eventId}>
        {body.action ? actions[body.action] : 'Исходный акт'} · {body.reason}
        {body.occurredAt && ' · замер ' + new Date(body.occurredAt).toLocaleString()}
        {body.value && ' · ' + body.value + ' ' + c.unit + (body.passed ? ' · соответствует' : ' · не соответствует')}
        {body.conclusion && (body.conclusion === 'positive' ? ' · допущено' : ' · отклонено')}
        <br/>{new Date(at).toLocaleString()} · автор {body.authorId} · {eventId}
      </li>)}</ol>
      {(edit || measure || decide) && <>
        {measure && <label>Время замера<input type="datetime-local" step="0.001" name="occurredAt" required/></label>}
        {measure && <label>Новый результат за всю партию, {c.unit}<input name="value" required maxLength={36}/></label>}
        {decide && <label>Повторное заключение<select name="conclusion" required><option value="">Выберите</option>
          <option value="negative">Отклонить</option>
          {last.passed && row.holds.length === 1 && <option value="positive">Допустить</option>}
        </select></label>}
        <label>{edit ? 'Программа или основание утверждения' : 'Протокол или основание решения'}
          <input required name="reason" maxLength={800}/></label>
        {edit && <button value="prepare">Сохранить версию программы</button>}
        {last.action === 'prepare' && decision && <button value="approve">Утвердить последнюю версию</button>}
        {measure && <button value="measure">Записать результат</button>}
        {decide && <button value="decide">Подтвердить заключение</button>}
      </>}
    </fieldset>
  </form>
}

function DensityReview({ row, busy, send }: { row: Output; busy: boolean; send: (command: Pending) => Promise<void> }) {
  const proposal = row.density?.proposal
  if (!proposal || row.density?.approval || !uuid.test(proposal.body.eventId) || !/^[a-f0-9]{64}$/.test(proposal.hash)) return null
  const { operationId, positionId, quantity, unit, source } = row
  return <fieldset disabled={busy}>
    <legend>{row.name} · партия {row.lotNumber} · {row.packageCode} · {quantity} {unit}</legend>
    <p>Версия ПЗ {source.versionId} · предложение {proposal.body.eventId}</p>
    <DensityHistory density={row.density!}/>
    <p>Партия останется заблокированной до отдельного решения ОТК.</p>
    <button onClick={() => {
      if (window.confirm('Утвердить исправление ' + proposal.body.oldValue + ' → ' + proposal.body.newValue + ' для партии ' + row.lotNumber + '?')) {
        void send({ operationId, positionId, quantity, unit, key: crypto.randomUUID(),
          body: { ...source, proposalId: proposal.body.eventId, proposalHash: proposal.hash } })
      }
    }}>Утвердить исправление</button>
  </fieldset>
}
