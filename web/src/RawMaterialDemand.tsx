import { useLayoutEffect, useState } from 'react'
import { RequestError, request } from './api'
import type { CatalogItem } from './warehouse-model'

type Material = { itemId: string; quantity: string; unit: string }
type Shortfall = Material & { creditedQuantity: string; shortfallQuantity: string }
type Result<T> = { orderId: string; versionId: string; materials: T[] }
type View<T> = { status: 'loading' } | { status: 'unavailable'; message: string } | { status: 'ready'; materials: T[] }

export function RawMaterialDemand({ orderPath, orderId, versionId, items, batches }: {
  orderPath: string; orderId: string; versionId: string; items: CatalogItem[]; batches?: { mass?: unknown; unit?: unknown; count?: unknown }[]
}) {
  const [view, setView] = useState<View<Material>>({ status: 'loading' })
  const [shortfall, setShortfall] = useState<View<Shortfall>>({ status: 'loading' })

  useLayoutEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load<T>(endpoint: string, setResult: (result: View<T>) => void, failure: string) {
      try {
        const demand = await request<Result<T>>(orderPath + endpoint, { signal, cache: 'no-store' })
        if (signal.aborted) return
        setResult(demand.orderId === orderId && demand.versionId === versionId
          ? { status: 'ready', materials: demand.materials }
          : { status: 'unavailable', message: 'Версия ПЗ изменилась. Обновите карточку.' })
      } catch (error) {
        if (signal.aborted) return
        const message = error instanceof RequestError && error.status === 409 ? error.message
          : error instanceof RequestError && [401, 403, 404].includes(error.status) ? 'Чтение недоступно для этой сессии или ПЗ.'
          : failure
        setResult({ status: 'unavailable', message })
      }
    }
    void load('/raw-material-demand', setView, 'Не удалось загрузить исходную потребность.')
    void load('/raw-material-shortfall', setShortfall, 'Не удалось загрузить предварительный дефицит.')
    return () => controller.abort()
  }, [orderPath, orderId, versionId])

  const batch = batches?.length === 1 && batches[0].count === 1 ? batches[0] : undefined
  return <section aria-label="Исходная потребность">
    <h3>Исходная потребность</h3>
    {view.status === 'ready' && <p>{typeof batch?.mass === 'string' && batch.mass && typeof batch.unit === 'string' && batch.unit
      ? `На партию ${batch.mass} ${batch.unit}` : 'Всего по плану ПЗ'} · Расчёт сервера</p>}
    {view.status === 'loading' && <p role="status">Загрузка исходной потребности…</p>}
    {view.status === 'unavailable' && <p role="status">{view.message}</p>}
    {view.status === 'ready' && <ul className="records">{view.materials.map(material => {
      const item = items.find(entry => entry.itemId === material.itemId)
      const balance = shortfall.status === 'ready' && shortfall.materials.find(line => line.itemId === material.itemId)
      return <li key={material.itemId}>{item?.name ?? material.itemId} · {material.quantity} {material.unit}
        {balance && <p>Зачтено: {balance.creditedQuantity} {balance.unit} · Предварительный дефицит: {balance.shortfallQuantity} {balance.unit}</p>}
      </li>
    })}</ul>}
    {shortfall.status === 'loading' && <p role="status">Загрузка предварительного дефицита…</p>}
    {shortfall.status === 'unavailable' && <p role="status">Предварительный дефицит недоступен. {shortfall.message}</p>}
  </section>
}
