import { useLayoutEffect, useState } from 'react'
import { RequestError, request } from './api'
import type { CatalogItem } from './warehouse-model'

type Material = { itemId: string; quantity: string; unit: string }
type Demand = { orderId: string; versionId: string; materials: Material[] }
type View = { status: 'loading' } | { status: 'unavailable'; message: string } | { status: 'ready'; materials: Material[] }

export function RawMaterialDemand({ path, orderId, versionId, items }: {
  path: string; orderId: string; versionId: string; items: CatalogItem[]
}) {
  const [view, setView] = useState<View>({ status: 'loading' })

  useLayoutEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      try {
        const demand = await request<Demand>(path, { signal })
        if (signal.aborted) return
        setView(demand.orderId === orderId && demand.versionId === versionId
          ? { status: 'ready', materials: demand.materials }
          : { status: 'unavailable', message: 'Версия ПЗ изменилась. Обновите карточку.' })
      } catch (error) {
        if (signal.aborted) return
        const message = error instanceof RequestError && error.status === 409 ? error.message
          : error instanceof RequestError && [401, 403, 404].includes(error.status) ? 'Потребность недоступна для этой сессии или ПЗ.'
          : 'Не удалось загрузить исходную потребность.'
        setView({ status: 'unavailable', message })
      }
    }
    void load()
    return () => controller.abort()
  }, [path, orderId, versionId])

  return <section aria-label="Исходная потребность">
    <h3>Исходная потребность</h3>
    {view.status === 'loading' && <p role="status">Загрузка исходной потребности…</p>}
    {view.status === 'unavailable' && <p role="status">{view.message}</p>}
    {view.status === 'ready' && <ul className="records">{view.materials.map(material => {
      const item = items.find(entry => entry.itemId === material.itemId)
      return <li key={material.itemId}>{item?.name ?? material.itemId} · {material.quantity} {material.unit}</li>
    })}</ul>}
  </section>
}
