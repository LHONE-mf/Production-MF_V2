import { DensityHistory, type Density } from './DensityHistory'
import { ResolutionHistory, type Resolution } from './SubmissionConflict'
import { useLayoutEffect, useState } from 'react'
import { request, RequestError } from '../api'
import { MeasurementList, validJournal, type Reading } from './MixingMeasurements'

type ClosedMix = {
  operationId: string; versionId: string; startedAt: string; startAuthorizationId: string
  submissionEventId: string; submittedBy: string; closeEventId: string; closedBy: string; closedAt: string
  resultEventId: string; outputLotId: string; quantity: string; unit: string; consumptionActionIds: string[]
  density?: Density
  submissionResolutions?: Resolution[]
  requirementsVersionId?: string
  measurements: Reading[]
}

export function ClosedMixes({ csrf, orderId, versionId }: { csrf: string; orderId: string; versionId: string }) {
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<ClosedMix[] | string>()
  useLayoutEffect(() => {
    setResult(undefined)
    if (!open) return
    const controller = new AbortController()
    const { signal } = controller
    const channel = new BroadcastChannel('mf-session-changed')
    const hide = () => setOpen(false)
    channel.onmessage = hide
    window.addEventListener('offline', hide, { signal })
    window.addEventListener('pagehide', hide, { signal })
    document.addEventListener('visibilitychange', hide, { signal })
    const path = '/production-orders/' + orderId + '/versions/' + versionId + '/closed-mixes'
    let timer: number
    async function load() {
      timer = window.setTimeout(hide, 15000)
      try {
        const mixes = await request<ClosedMix[]>(path, { signal, csrf, cache: 'no-store' })
        if (signal.aborted) return
        window.clearTimeout(timer)
        if (!mixes.length || !mixes.every(mix => mix.versionId === versionId && mix.measurements.length &&
          validJournal(mix) && Array.isArray(mix.consumptionActionIds))) throw new Error()
        setResult(mixes)
        timer = window.setTimeout(load, 30000)
      } catch (error) {
        window.clearTimeout(timer)
        if (!signal.aborted) setResult(error instanceof RequestError ? error.message : 'Не удалось получить журнал замесов.')
      }
    }
    void load()
    return () => { controller.abort(); window.clearTimeout(timer); channel.close() }
  }, [open, csrf, orderId, versionId])

  return <>
    <button type="button" className="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? 'Скрыть закрытые замесы' : 'Показать закрытые замесы'}
    </button>
    {open && (!result ? <p role="status">Загрузка журнала…</p> : typeof result === 'string' ? <p role="status">{result}</p>
      : result.map(mix => <section key={mix.operationId} style={{ overflowWrap: 'anywhere' }}>
        <h4>Закрытый замес · {mix.quantity} {mix.unit}</h4>
        <p>Партия {mix.outputLotId} · Версия ПЗ {mix.versionId}</p>
        {mix.requirementsVersionId && <p>Версия требований результата · {mix.requirementsVersionId}</p>}
        <p>Старт {new Date(mix.startedAt).toLocaleString()} · Передал {mix.submittedBy}</p>
        <p>Закрыл {mix.closedBy} · {new Date(mix.closedAt).toLocaleString()}</p>
        <details>
          <summary>Связанные записи</summary>
          <p>Операция {mix.operationId} · Допуск {mix.startAuthorizationId}</p>
          <p>Расход · {mix.consumptionActionIds.join(', ')}</p>
          <p>Передача {mix.submissionEventId} · Результат {mix.resultEventId} · Закрытие {mix.closeEventId}</p>
        </details>
        <ResolutionHistory rows={mix.submissionResolutions} />
        <MeasurementList measurements={mix.measurements} />
        {mix.density && <DensityHistory density={mix.density}/>}
      </section>))}
  </>
}
