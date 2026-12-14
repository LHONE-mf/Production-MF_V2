import { useLayoutEffect, useState } from 'react'
import { request, RequestError } from './api'
import { requireChiefSession } from './OperationAssignment'

const indicatorNames = {
  viscosity: 'Вязкость', density: 'Плотность', grind_fineness: 'Тонкость помола', dry_solids_fraction: 'Доля сухого остатка',
}
type Indicator = keyof typeof indicatorNames
type Reading = {
  mixingIndicator?: Indicator
  corrections?: { correctionId: string; oldValue: string; newValue: string; reason: string; authorId: string; occurredAt: string }[]
  measurementId: string; occurredAt: string; parameter: string; value: string; unit: string
  sampleContext: Record<string, string>; authorId: string; lotId: string | null
}
type Result = {
  latestMeasurementIds?: Partial<Record<Indicator, string>>
  missingMixingIndicators?: Indicator[]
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

function IndicatorSummary({ result }: { result: Result }) {
  const { latestMeasurementIds, missingMixingIndicators } = result
  if (!latestMeasurementIds || !missingMixingIndicators) return <p>Сводка по показателям недоступна.</p>
  const latest = Object.entries(latestMeasurementIds)
  if (!latest.length && !missingMixingIndicators.length) return <p>Привязка показателей не подтверждена.</p>
  return <>
    <h4>Последние замеры по показателям</h4>
    <dl style={{ overflowWrap: 'anywhere' }}>
      {latest.map(([code, id]) => {
        const row = result.measurements.find(item => item.measurementId === id && item.mixingIndicator === code)
        if (!row?.mixingIndicator) return <div key={code}><dt>Замер недоступен</dt><dd>Обновите измерения.</dd></div>
        return <div key={code}>
          <dt><strong>{indicatorNames[row.mixingIndicator]}</strong></dt>
          <dd>{row.parameter} — {row.value} {row.unit} · Автор {row.authorId}
            {' · '}<time dateTime={row.occurredAt}>{new Date(row.occurredAt).toLocaleString('ru-RU')}</time>
          </dd>
        </div>
      })}
    </dl>
    {missingMixingIndicators.length > 0 && <p><strong>Нет подтверждённого замера по коду</strong> · {missingMixingIndicators.map(code => indicatorNames[code]).join(', ')}</p>}
  </>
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
        <IndicatorSummary result={result} />
        {!result.measurements.length ? <p>Подтверждённых измерений пока нет.</p> : <>
          <h4>История подтверждённых измерений</h4>
          <ul className="records" style={{ overflowWrap: 'anywhere' }}>{result.measurements.map(row => <li key={row.measurementId}>
            <strong>{row.parameter} — {row.value} {row.unit}</strong>
            <p><time dateTime={row.occurredAt}>{new Date(row.occurredAt).toLocaleString('ru-RU')}</time> · Автор {row.authorId}</p>
            <p>{row.mixingIndicator ? indicatorNames[row.mixingIndicator] : 'Без привязки к показателю'}</p>
            {row.corrections?.map(change => <p key={change.correctionId}>
              Исправление {change.oldValue} → {change.newValue} {row.unit} · {change.reason} · Автор {change.authorId}
              {' · '}<time dateTime={change.occurredAt}>{new Date(change.occurredAt).toLocaleString('ru-RU')}</time>
            </p>)}
            {row.lotId && <p>Исходная партия {row.lotId}</p>}
            {Object.entries(row.sampleContext).map(([name, value]) => <p key={name}>{name} — {value}</p>)}
          </li>)}</ul>
        </>}
      </>)}
  </section>
}
