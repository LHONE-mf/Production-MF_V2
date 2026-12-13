import { useLayoutEffect, useState } from 'react'
import { request, RequestError } from './api'
import { requireChiefSession } from './OperationAssignment'

type Reading = {
  measurementId: string; occurredAt: string; parameter: string; value: string; unit: string
  sampleContext: Record<string, string>; authorId: string; lotId: string | null
}
type Result = {
  operationId: string; versionId: string; operationStatus: 'Операция не закрыта'; measurements: Reading[]
}
const disconnected = 'Нет связи с сервером. Проверьте подключение и повторите запрос.'
const denied = 'Доступ к измерениям потерян. Проверьте сеанс.'

function failure(error: unknown) {
  if (error instanceof RequestError) {
    if (error.status === 401 || error.status === 403) return denied
    if (error.status === 404) return 'Замес ещё не начат или больше недоступен.'
  }
  return error instanceof TypeError ? disconnected : 'Не удалось получить измерения. Повторите запрос.'
}

export function MixingMeasurements({ csrf, operationId, versionId }: {
  csrf: string; operationId: string; versionId: string
}) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<Result | string>()

  useLayoutEffect(() => {
    setResult(undefined)
    if (!attempt) return
    const controller = new AbortController()
    const { signal } = controller
    const channel = new BroadcastChannel('mf-session-changed')
    let timer = window.setTimeout(() => clear('Сервер не ответил. Повторите запрос.'), 15000)
    function clear(message?: string) {
      controller.abort()
      window.clearTimeout(timer)
      setResult(message)
      if (!message) setAttempt(0)
    }
    const hide = () => clear()
    const offline = () => clear(disconnected)
    channel.onmessage = () => clear(denied)
    window.addEventListener('offline', offline)
    window.addEventListener('pagehide', hide)
    document.addEventListener('visibilitychange', hide)

    async function load() {
      if (document.hidden) return hide()
      if (!navigator.onLine) return offline()
      try {
        const data = await request<Result>('/operations/' + operationId + '/measurements', { signal, cache: 'no-store' })
        await requireChiefSession(csrf, signal)
        if (signal.aborted) return
        if (data.operationId !== operationId || data.versionId !== versionId ||
          data.operationStatus !== 'Операция не закрыта' || !Array.isArray(data.measurements)) return clear(denied)
        setResult(data)
        window.clearTimeout(timer)
        timer = window.setTimeout(() => setAttempt(n => n + 1), 30000)
      } catch (error) {
        if (!signal.aborted) clear(failure(error))
      }
    }
    void load()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      channel.close()
      window.removeEventListener('offline', offline)
      window.removeEventListener('pagehide', hide)
      document.removeEventListener('visibilitychange', hide)
    }
  }, [attempt, csrf, operationId, versionId])

  return <section aria-label="Промежуточные измерения">
    <div className="button-row">
      <button type="button" className="secondary" onClick={() => setAttempt(n => n + 1)}>
        {attempt ? 'Обновить измерения' : 'Показать измерения'}
      </button>
      {!!attempt && <button type="button" className="secondary" onClick={() => setAttempt(0)}>Скрыть</button>}
    </div>
    {!!attempt && (!result ? <p role="status">Загрузка измерений…</p>
      : typeof result === 'string' ? <p role="alert">{result}</p>
      : <>
        <p role="status"><strong>{result.operationStatus}</strong></p>
        {!result.measurements.length ? <p>Подтверждённых измерений пока нет.</p> : <>
          <h4>Подтверждённые сервером измерения</h4>
          <ul className="records" style={{ overflowWrap: 'anywhere' }}>{result.measurements.map(row => <li key={row.measurementId}>
            <strong>{row.parameter} — {row.value} {row.unit}</strong>
            <p><time dateTime={row.occurredAt}>{new Date(row.occurredAt).toLocaleString('ru-RU')}</time> · Автор {row.authorId}</p>
            {row.lotId && <p>Исходная партия {row.lotId}</p>}
            {Object.entries(row.sampleContext).map(([name, value]) => <p key={name}>{name} — {value}</p>)}
          </li>)}</ul>
        </>}
      </>)}
  </section>
}
