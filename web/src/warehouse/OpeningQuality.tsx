import { useLayoutEffect, useRef, useState } from 'react'
import { request, RequestError } from '../api'
import { qualityReasons } from './IncomingQuality'

type Reference = { stageId: string; actNumber: string; rowNumber: number; lotId: string }
type Row = Reference & {
  lotNumber: string; manufacturer: string; sku: string; name: string; unit: string
  manufacturedOn: string; expiresAt: string; asOf: string; decisionId: string | null
  packages: { code: string; location: string; quantity: string; available: string; reason: string | null; holds: string[] }[]
}
type Attempt = { key: string; body: Reference & {
  number: string; inspectedOn: string; validity: 'valid'; conclusion: 'positive'
} }
const path = '/inventory/opening/quality'
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function matches(row: Reference, ref: Reference) {
  return row.stageId === ref.stageId && row.actNumber === ref.actNumber &&
    row.rowNumber === ref.rowNumber && row.lotId === ref.lotId
}
function candidate(row: Row) {
  return row.decisionId === null && row.expiresAt && row.manufacturedOn && row.packages.length > 0 &&
    row.packages.every(p => p.reason === 'opening_unverified' && p.holds.length === 1 && p.holds[0] === p.reason)
}

// Keep one unresolved command across tabs and restarts. Never persist the session secret or plaintext.
async function journal(csrf: string) {
  const encode = (text: string) => new TextEncoder().encode(text)
  const raw = await crypto.subtle.digest('SHA-256', encode(path + csrf))
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const name = path + ':' + new Uint8Array(await crypto.subtle.digest('SHA-256', raw)).join('-')
  return {
    name,
    async read(): Promise<Attempt | undefined> {
      const saved = localStorage.getItem(name)
      if (saved === null) return
      const bytes = new Uint8Array(JSON.parse(saved))
      const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12))
      return JSON.parse(new TextDecoder().decode(data))
    },
    async save(command: Attempt) {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encode(JSON.stringify(command)))
      localStorage.setItem(name, JSON.stringify([...iv, ...new Uint8Array(data)]))
    },
  }
}

export function OpeningQuality({ csrf }: { csrf: string }) {
  const [rows, show] = useState<Row[]>()
  const [pending, save] = useState<Attempt>()
  const [message, report] = useState('')
  const [busy, lock] = useState(false)
  const lifetime = useRef<AbortController>(undefined)

  useLayoutEffect(() => {
    const channel = new BroadcastChannel('mf-session-changed')
    function clear() {
      lifetime.current?.abort()
      show(undefined)
      save(undefined)
      lock(false)
      report('Состояние неизвестно. Заново проверьте полномочия и остатки.')
    }
    channel.onmessage = clear
    window.addEventListener('pagehide', clear)
    window.addEventListener('offline', clear)
    document.addEventListener('visibilitychange', clear)
    return () => {
      lifetime.current?.abort()
      channel.close()
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('offline', clear)
      document.removeEventListener('visibilitychange', clear)
    }
  }, [csrf])

  async function check(command?: Attempt) {
    if (busy) return
    const controller = new AbortController()
    lifetime.current = controller
    const active = controller.signal
    const options = { csrf, cache: 'no-store' as const, signal: AbortSignal.any([active, AbortSignal.timeout(20000)]) }
    lock(true)
    show(undefined)
    save(undefined)
    report('')
    try {
      const store = await journal(csrf)
      await navigator.locks.request(store.name, { signal: options.signal }, async () => {
        const saved = await store.read()
        let current = await request<Row[]>(path, options)
        let note = ''
        if (command) {
          const { key, body } = command
          const row = current.find(r => matches(r, body))
          if (!row || (saved ? saved.key !== key : pending)) throw Error()
          if (active.aborted) return
          if (!saved && !candidate(row)) {
            show(current)
            report('Состояние партии изменилось. Запрос не отправлен.')
            return
          }
          const ref = await request<Reference>(path + '/' + row.lotId, options)
          if (!matches(row, ref)) throw Error()
          if (!saved) await store.save(command)
          let decision: string | undefined
          try {
            const ack = await request<{ decisionId: string }>(path, {
              ...options, method: 'POST', idempotencyKey: key, body: (saved ?? command).body,
            })
            if (!uuid.test(ack.decisionId)) throw Error()
            decision = ack.decisionId
          } catch (error) {
            if (!(error instanceof RequestError && ((error.status === 400 && error.code === 'invalid_request') ||
                (error.status === 409 && error.code === 'version_stale')))) throw error
            note = error.message
          }
          current = await request<Row[]>(path, options)
          if (decision && !current.some(r => matches(r, body) && r.decisionId === decision)) throw Error()
          if (active.aborted) return
          localStorage.removeItem(store.name)
        }
        if (active.aborted) return
        if (!command && saved) {
          if (!current.some(r => matches(r, saved.body))) throw Error()
          save(saved)
        }
        show(current)
        report(note)
      })
    } catch {
      if (!active.aborted) report('Состояние неизвестно. Проверьте соединение и обновите остатки ОТК.')
    } finally { if (!active.aborted) lock(false) }
  }

  return <section className="card opening">
    <div className="section-bar">
      <h2>ОТК · начальные остатки</h2>
      <button disabled={busy} onClick={() => void check()}>Обновить остатки ОТК</button>
    </div>
    <p>Здесь ОТК проверяет партии из проведённого акта. Решение по протоколу не меняет количество и не снимает другие ограничения.</p>
    {busy && <p role="status">Сверяем данные с сервером…</p>}
    {message && <p role="alert">{message}</p>}
    {rows?.length === 0 && <p>Нет доступных строк проведённого акта.</p>}
    {rows?.length ? <small>Состояние на {rows[0].asOf} · доступное количество по данным склада. Выдача требует отдельной проверки.</small> : null}
    <ul className="records">{rows?.map(row => {
      const { stageId, actNumber, rowNumber, lotId } = row
      return <li key={lotId}>
        <strong>Акт № {actNumber} · строка {rowNumber} · {row.sku} {row.name}</strong>
        <p>Партия {row.lotNumber} · {row.manufacturer} · изготовлено {row.manufacturedOn} · срок до {row.expiresAt}</p>
        <small>Акт {stageId} · партия {lotId}</small>
        {row.decisionId && <p>Решение ОТК зарегистрировано · {row.decisionId}</p>}
        {row.packages.map((p, index) => {
          const reasons = [...new Set([...(p.reason ? [p.reason] : []), ...p.holds])]
          return <p key={index}>{p.code} · {p.location} · {p.quantity} {row.unit} · {' '}
            {reasons.length ? <span className="badge warning">Недоступно · {reasons.map(r => qualityReasons[r] ?? r).join(', ')}</span>
              : row.decisionId && uuid.test(row.decisionId) && row.expiresAt && p.reason === null && p.available
                ? <strong>Доступно {p.available} {row.unit}</strong> : 'Доступность неизвестна'}</p>
        })}
        {pending && matches(row, pending.body) && <>
          <p>Нет квитанции запроса по протоколу № {pending.body.number} от {pending.body.inspectedOn}.</p>
          <button onClick={() => void check(pending)}>Повторить исходный запрос</button>
        </>}
        {!pending && candidate(row) && <form autoComplete="off" onSubmit={event => {
          event.preventDefault()
          const data = new FormData(event.currentTarget)
          void check({ key: crypto.randomUUID(), body: { stageId, actNumber, rowNumber, lotId,
            number: String(data.get('number')).trim(), inspectedOn: String(data.get('date')),
            validity: 'valid', conclusion: 'positive' } })
        }}>
          <div className="quality-fields">
            <label>Номер протокола<input name="number" required maxLength={120} pattern=".*\S.*" /></label>
            <label>Дата контроля<input name="date" type="date" required /></label>
          </div>
          <label className="actions"><input type="checkbox" required />Сверил оригинал с этой строкой, партией и всеми упаковками. Протокол действует, заключение положительное.</label>
          <button>Подтвердить допуск по протоколу</button>
        </form>}
      </li>
    })}</ul>
  </section>
}
