import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { request, RequestError } from '../api'
import { requireChiefSession } from '../OperationAssignment'

type Review = {
  operationId: string; authorId: string; closed: boolean; versionId: string; submissionEventId: string
  itemId: string; sku: string; name: string; mixType: string; quantity: string; unit: string; qcRequired: boolean
  locations: { id: string; code: string }[]
}
type Command = {
  key: string
  body: { decision: 'close'; versionId: string; submissionEventId: string; locationId: string
    lotNumber: string; packageCode: string; packageKind: string }
}
export type CloseDraft = Pick<Command['body'], 'lotNumber' | 'packageCode' | 'packageKind' | 'locationId'>
  & { scope: string }

const labels = { lotNumber: 'Номер партии', packageCode: 'Код упаковки', packageKind: 'Вид упаковки' }
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export function MixingClose({ operation, version, submission, csrf, draft, refresh }: {
  draft: RefObject<CloseDraft | undefined>
  operation: string; version: string; submission?: string; csrf: string; refresh: (movement?: string) => void
}) {
  const path = '/operations/' + operation
  const [review, setReview] = useState<Review>()
  const [pending, setPending] = useState<Command>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const lifetime = useRef<AbortSignal>(undefined)
  const [fields, edit] = useState({ lotNumber: '', packageCode: '', packageKind: '', locationId: '' })
  const { locationId } = fields
  const storage = (actor: string) => 'mix-close:' + actor + ':' + operation

  useLayoutEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    lifetime.current = signal
    async function check() {
      try {
        const data = await request<Review>(path + '/close-review', { cache: 'no-store', signal })
        await requireChiefSession(csrf, signal)
        if (signal.aborted) return
        if (data.operationId !== operation || !uuid.test(data.authorId)) throw Error()
        const saved = sessionStorage.getItem(storage(data.authorId))
        if (saved) setPending(JSON.parse(saved))
        else if (data.closed === true) return
        else if (data.closed !== false || data.versionId !== version || !submission ||
          data.submissionEventId !== submission || !uuid.test(submission) || typeof data.qcRequired !== 'boolean' ||
          !uuid.test(data.itemId) || !data.locations?.length || !data.locations.every(l => uuid.test(l.id) && l.code) ||
          !data.quantity || !data.unit || !data.name || !data.sku || !data.mixType) throw Error()
        const scope = [operation, version, submission, data.authorId].join(':')
        if (!saved && draft.current?.scope === scope) {
          const { lotNumber, packageCode, packageKind, locationId } = draft.current
          edit({ lotNumber, packageCode, packageKind,
            locationId: data.locations.some(l => l.id === locationId) ? locationId : '' })
        }
        setReview(data)
      } catch (error) {
        if (!signal.aborted) setMessage(error instanceof RequestError && error.status === 409
          ? error.message : 'Закрытие недоступно. Обновите журнал.')
      }
    }
    void check()
    return () => controller.abort()
  }, [path, csrf, version, submission])

  function change(field: string, value: string) {
    if (!review) return
    const next = { ...fields, [field]: value }
    draft.current = { ...next, scope: [operation, version, submission, review.authorId].join(':') }
    edit(next)
  }

  async function send(data: Review, command: Command) {
    const name = storage(data.authorId)
    const active = lifetime.current
    if (!active || active.aborted) return
    setBusy(true)
    try {
      const signal = AbortSignal.any([active, AbortSignal.timeout(15000)])
      await requireChiefSession(csrf, signal)
      if (signal.aborted) return
      const original = JSON.stringify(command)
      const saved = sessionStorage.getItem(name)
      if (saved && saved !== original) return refresh()
      sessionStorage.setItem(name, original)
      setPending(command)
      const ack = await request<Record<string, string>>(path + '/close', {
        method: 'POST', body: command.body, csrf, signal, idempotencyKey: command.key,
      })
      if (ack.operationId !== operation || ack.authorId !== data.authorId || ack.requestId !== command.key ||
          ack.versionId !== command.body.versionId || ack.submissionEventId !== command.body.submissionEventId ||
          !uuid.test(ack.eventId) || !uuid.test(ack.movementId) || !uuid.test(ack.outputLotId)) throw Error()
      sessionStorage.removeItem(name)
      draft.current = undefined
      if (!active.aborted) refresh(ack.movementId)
    } catch (error) {
      if (error instanceof RequestError && [400, 409].includes(error.status)) {
        sessionStorage.removeItem(name)
        setPending(undefined)
        setReview(undefined)
        setMessage(error.message + '. Обновите журнал.')
      } else setMessage('Нет квитанции. Проверьте соединение и сеанс.')
    } finally { setBusy(false) }
  }

  return <section aria-label="Закрытие замеса">
    <p>Версия ПЗ {version}</p>
    {message && <p role="alert">{message}</p>}
    {review && (pending ? <>
      <p>Запрос {pending.key} · партия {pending.body.lotNumber} · {pending.body.packageKind} {pending.body.packageCode}</p>
      <button type="button" disabled={busy} onClick={() => void send(review, pending)}>
        {busy ? 'Ожидание квитанции…' : 'Повторить исходное закрытие'}
      </button>
    </> : <fieldset disabled={busy}>
      <legend>Приход суспензии · {review.mixType}</legend>
      <p>{review.sku} · {review.name} · {review.quantity} {review.unit}</p>
      <p>{review.qcRequired ? 'До допуска ОТК остаток недоступен.' : 'ОТК не требуется.'}</p>
      <label>Место прихода<select value={locationId} onChange={e => change('locationId', e.target.value)}>
        <option value="">Выберите место</option>
        {review.locations.map(l => <option key={l.id} value={l.id}>{l.code}</option>)}
      </select></label>
      {Object.entries(labels).map(([key, label]) => <label key={key}>{label}
        <input maxLength={120} value={fields[key as keyof typeof fields]}
          onChange={e => change(key, e.target.value)} /></label>)}
      <button type="button" disabled={!locationId || Object.values(fields).some(v => !v || v !== v.trim())}
        onClick={() => {
          if (window.confirm('Подтверждаю массу и расхождение. Закрыть замес и оформить один приход?')) {
            void send(review, { key: crypto.randomUUID(), body: { decision: 'close', versionId: version,
              submissionEventId: review.submissionEventId, ...fields } })
          }
        }}>Закрыть замес</button>
    </fieldset>)}
  </section>
}
