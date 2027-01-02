import { DensityHistory, type Density } from './DensityHistory'
import { SubmissionConflict, ResolutionHistory, type Conflict, type Resolution } from './SubmissionConflict'
import { indicatorNames } from './indicators'
import { MixingClose, type CloseDraft } from './MixingClose'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { request, RequestError } from '../api'
import { requireChiefSession } from '../OperationAssignment'

type Indicator = keyof typeof indicatorNames
export type Reading = {
  versionId?: string
  measurementPurpose?: 'suspension_mass'
  mixingIndicator?: Indicator
  corrections?: { correctionId: string; oldValue: string; newValue: string; reason: string; authorId: string; occurredAt: string }[]
  measurementId: string; occurredAt: string; parameter: string; value: string; unit: string
  sampleContext: Record<string, string>; authorId: string; lotId: string | null
}
type Result = {
  density?: Density
  requirementsVersionId?: string
  viscosityTarget?: { value: string; unit: string }
  submissionConflicts?: Conflict[]
  submissionResolutions?: Resolution[]
  latestSubmission?: { eventId: string; authorId: string; receivedAt: string; revision: number; stale: boolean }
  balance?: { chargedMg: string; differenceMg: string }
  tolerances?: { mixType: string; toleranceText?: string }[]
  consumptionReview?: { missingConsumptionItemIds?: unknown; latestDraws?: unknown }
  submissionReview?: { eventId: string; matchesSubmittedDraws?: unknown; matchesSubmittedReadings?: unknown }
  reviewGaps?: unknown
  hasMissingConsumptionFact?: unknown
  suspensionMassMeasurementId?: string
  latestMeasurementIds?: Partial<Record<Indicator, string>>
  missingMixingIndicators?: Indicator[]
  operationId: string; versionId: string; operationStatus: 'Операция не закрыта' | 'Операция закрыта'; measurements: Reading[]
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

export function validJournal({ missingMixingIndicators: missing, latestMeasurementIds: latest, measurements }:
  Pick<Result, 'missingMixingIndicators' | 'latestMeasurementIds' | 'measurements'>) {
  const indicator = (code: unknown) => typeof code === 'string' && Object.hasOwn(indicatorNames, code)
  if (missing !== undefined && (!Array.isArray(missing) || !missing.every(indicator))) return false
  if (latest !== undefined && (!latest || typeof latest !== 'object' || Array.isArray(latest) ||
    !Object.keys(latest).every(indicator))) return false
  return measurements.every(row => row && typeof row.measurementId === 'string' && row.measurementId &&
    [row.parameter, row.value, row.unit, row.authorId, row.occurredAt].every(value => typeof value === 'string') &&
    (row.mixingIndicator === undefined || indicator(row.mixingIndicator)) &&
    row.sampleContext && typeof row.sampleContext === 'object' && !Array.isArray(row.sampleContext) &&
    Object.values(row.sampleContext).every(value => typeof value === 'string') &&
    (row.corrections === undefined || Array.isArray(row.corrections) && row.corrections.every(change =>
      change && [change.oldValue, change.newValue, change.reason, change.authorId, change.occurredAt]
        .every(value => typeof value === 'string'))))
}

const gapLabels = {
  mixing_indicators: 'Не хватает обязательных замеров.',
  suspension_mass: 'Нет замера массы суспензии.',
  no_consumption: 'Нет проведённого расхода.',
  ambiguous_consumption: 'Не удалось однозначно определить последний расход.',
  remaining_confirmations: 'Подтверждены не все остатки.',
}

function ReviewSummary({ result }: { result: Result }) {
  const { reviewGaps: gaps, missingMixingIndicators: missing, latestMeasurementIds: latest,
    suspensionMassMeasurementId: mass, measurements } = result
  const unavailable = <p>Сводка проверки недоступна.</p>
  if (!Array.isArray(gaps) || !gaps.every((code): code is keyof typeof gapLabels =>
    typeof code === 'string' && Object.hasOwn(gapLabels, code)) ||
    new Set(gaps).size !== gaps.length ||
    gaps.filter(code => code !== 'mixing_indicators' && code !== 'suspension_mass').length > 1) return unavailable

  // Check the server's references, never select replacements from history.
  if (!latest || !Array.isArray(missing) || gaps.includes('mixing_indicators') !== !!missing.length) return unavailable
  if (measurements.some(row => row.measurementPurpose === 'suspension_mass' &&
    (row.mixingIndicator !== undefined || row.lotId != null))) return unavailable
  if (mass && Object.values(latest).includes(mass)) return unavailable
  const codes = [...Object.keys(latest), ...missing]
  if (codes.length !== Object.keys(indicatorNames).length || new Set(codes).size !== codes.length ||
    Object.entries(latest).some(([code, id]) => !id ||
      !measurements.some(row => row.measurementId === id && row.mixingIndicator === code))) return unavailable
  if (gaps.includes('suspension_mass') ? mass !== undefined :
    !mass || !measurements.some(row => row.measurementId === mass && row.measurementPurpose === 'suspension_mass')) return unavailable

  return <>
    <h4>Проверка на момент запроса</h4>
    {gaps.length ? gaps.map(code => <p key={code}>{gapLabels[code]}</p>) :
      <p>Нет пропусков в трёх группах данных — контрольные показатели, масса суспензии и подтверждения остатков. Это не разрешает закрытие замеса.</p>}
  </>
}

function consumptionText(hasMissingConsumptionFact: unknown, reviewGaps: unknown) {
  if (hasMissingConsumptionFact === true) return 'По одному или нескольким компонентам нет записи о расходе.'
  if (hasMissingConsumptionFact === false && !(Array.isArray(reviewGaps) && reviewGaps.includes('no_consumption'))) {
    return 'По каждому компоненту есть запись о расходе. Она может быть частичной.'
  }
  return 'Наличие записей о расходе по компонентам неизвестно.'
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

// Bind a fresh server review only to the complete handoff actually displayed.
function displayedSubmission(result: Result) {
  const { latestSubmission: last, submissionReview: comparison, reviewGaps, balance } = result
  const mass = result.measurements.find(row => row.measurementId === result.suspensionMassMeasurementId)
  if (result.operationStatus !== 'Операция не закрыта' || last?.stale !== false || !uuid.test(last.authorId) ||
      !comparison || last.eventId !== comparison.eventId || comparison.matchesSubmittedReadings !== true ||
      comparison.matchesSubmittedDraws !== true || !Array.isArray(reviewGaps) || reviewGaps.length ||
      result.hasMissingConsumptionFact !== false || mass?.measurementPurpose !== 'suspension_mass' ||
      !mass.value || !mass.unit || !uuid.test(mass.authorId) || !balance?.chargedMg || !balance.differenceMg) return
  return last.eventId
}

function ConsumptionDetails({ result }: { result: Result }) {
  const { consumptionReview: review, submissionReview: submitted, hasMissingConsumptionFact: missing, reviewGaps } = result
  const gaps = Array.isArray(reviewGaps) ? reviewGaps : undefined
  const items = review?.missingConsumptionItemIds
  const known = Array.isArray(items) && items.every(id => typeof id === 'string' && uuid.test(id)) &&
    new Set(items).size === items.length && !!items.length === missing
  const draws = review?.latestDraws
  const available = Array.isArray(draws) && draws.length > 0 && gaps &&
    !gaps.includes('no_consumption') && !gaps.includes('ambiguous_consumption') &&
    draws.every(row => typeof row?.consumptionEventId === 'string' && uuid.test(row.consumptionEventId) &&
      typeof row.remainingConfirmed === 'boolean') &&
    new Set(draws.map(row => row.consumptionEventId)).size === draws.length &&
    draws.some(row => !row.remainingConfirmed) === gaps.includes('remaining_confirmations')
  const { latestSubmission: last, balance, tolerances } = result
  const mass = result.measurements.find(row => row.measurementPurpose === 'suspension_mass' &&
    row.measurementId === result.suspensionMassMeasurementId)
  const comparison = submitted?.matchesSubmittedDraws
  const readings = submitted?.matchesSubmittedReadings
  return <>
    <p>{consumptionText(review === undefined || known ? missing : undefined, reviewGaps)}</p>
    {!known ? <p>Список пропусков недоступен.</p> :
      items.map(id => <p key={id}>Нет расхода по компоненту {id}</p>)}
    <h4>Остатки по последним расходам</h4>
    {available ? draws.map(row => <p key={row.consumptionEventId}>
      {row.remainingConfirmed ? 'Остаток подтверждён' : 'Остаток не подтверждён'} · расход {row.consumptionEventId}
    </p>) : <p>Нет сведений по отдельным расходам.</p>}
    <h4>Сверка с переданным замесом</h4>
    {last && <>
      <p>Передача №{last.revision} · {new Date(last.receivedAt).toLocaleString('ru-RU')} · Автор {last.authorId} · {last.eventId}</p>
      <p><strong>{last.stale === false && readings === true && comparison === true
        ? 'Передача актуальна на момент чтения.'
        : 'Проверка устарела. Оператор должен повторно передать весь замес.'}</strong></p>
    </>}
    {mass && <>
      <p>Фактическая масса суспензии {mass.value} {mass.unit} · Автор {mass.authorId}</p>
      {balance ? <p>Закладки {balance.chargedMg} мг · Масса минус закладки {balance.differenceMg} мг</p>
        : <p>Сверка массы недоступна.</p>}
    </>}
    {tolerances?.map(row => <p key={row.mixType}>{row.mixType} · Допуск {row.toleranceText ?? 'не задан, решает мастер'}</p>)}
    <p>{readings === true ? 'Замеры совпадают.' : readings === false ? 'Замеры изменились.' : 'Нет сведений о сверке замеров.'}</p>
    <p>{comparison === null ? 'Нельзя однозначно сравнить расход.' :
      available && comparison === true ? 'Расход совпадает.' :
      available && comparison === false ? 'Расход изменился после передачи.' : 'Нет сведений о сверке расхода.'}</p>
  </>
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

export function MixingMeasurements({ csrf, operationId, versionId, onClosed }: {
  csrf: string; operationId: string; versionId: string; onClosed: (movement: string) => void
}) {
  const reasons = useMemo(() => new Map<string, string>(), [csrf, operationId, versionId])
  const draft = useRef<CloseDraft>(undefined)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<Result | string>()

  useLayoutEffect(() => {
    setResult(undefined)
    if (!attempt) return reasons.clear()
    const controller = new AbortController()
    const { signal } = controller
    const channel = new BroadcastChannel('mf-session-changed')
    let timer = window.setTimeout(() => clear('Сервер не ответил. Повторите запрос.'), 15000)
    function clear(message?: string) {
      controller.abort()
      window.clearTimeout(timer)
      reasons.clear()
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
          !['Операция не закрыта', 'Операция закрыта'].includes(data.operationStatus) || !Array.isArray(data.measurements)) return clear(denied)
        if (!validJournal(data)) return clear('Не удалось прочитать журнал замеса.')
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
  }, [attempt, csrf, operationId, versionId, reasons])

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
        {result.requirementsVersionId && result.requirementsVersionId !== versionId &&
          <p>Запуск · {versionId}<br />Действуют требования · {result.requirementsVersionId}</p>}
        {result.viscosityTarget && <p>Новая цель вязкости · {result.viscosityTarget.value} {result.viscosityTarget.unit}</p>}
        <ReviewSummary result={result} />
        <h4>Расход по компонентам</h4>
        <div style={{ overflowWrap: 'anywhere' }}><ConsumptionDetails result={result} /></div>
        <IndicatorSummary result={result} />
        <MixingClose key={attempt} draft={draft} operation={operationId} version={result.requirementsVersionId ?? versionId} csrf={csrf}
          submission={displayedSubmission(result)} refresh={movement => {
              if (movement) onClosed(movement)
              setAttempt(n => n + 1)
            }} />
        {!result.measurements.length ? <p>Подтверждённых измерений пока нет.</p> : <>
          <h4>История подтверждённых измерений</h4>
          <MeasurementList measurements={result.measurements} />
          {result.density && <DensityHistory density={result.density}/>}
        </>}
        {result.submissionConflicts?.map(row => <SubmissionConflict key={row.eventId} row={row} reasons={reasons}
          operation={operationId} csrf={csrf} refresh={() => setAttempt(n => n + 1)} />)}
        <ResolutionHistory rows={result.submissionResolutions} />
        {(result.submissionConflicts || result.submissionResolutions) && <p>{displayedSubmission(result)
          ? 'Передача всего замеса по v2 актуальна. Повторять её не требуется.'
          : 'Для закрытия нужна актуальная передача всего замеса по v2.'}</p>}
      </>)}
  </section>
}

export function MeasurementList({ measurements }: { measurements: Reading[] }) {
  return <ul className="records" style={{ overflowWrap: 'anywhere' }}>{measurements.map(row => <li key={row.measurementId}>
    {row.versionId && <p>Версия измерения · {row.versionId}</p>}
    <strong>{row.parameter} — {row.value} {row.unit}</strong>
    <p><time dateTime={row.occurredAt}>{new Date(row.occurredAt).toLocaleString('ru-RU')}</time> · Автор {row.authorId}</p>
    <p>{row.measurementPurpose === 'suspension_mass' ? 'Масса суспензии' :
      row.mixingIndicator ? indicatorNames[row.mixingIndicator] : 'Без привязки к показателю'}</p>
    {row.corrections?.map(change => <p key={change.correctionId}>
      Исправление {change.oldValue} → {change.newValue} {row.unit} · {change.reason} · Автор {change.authorId}
      {' · '}<time dateTime={change.occurredAt}>{new Date(change.occurredAt).toLocaleString('ru-RU')}</time>
    </p>)}
    {row.lotId && <p>Исходная партия {row.lotId}</p>}
    {Object.entries(row.sampleContext).map(([name, value]) => <p key={name}>{name} — {value}</p>)}
  </li>)}</ul>
}
