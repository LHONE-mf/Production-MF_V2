export type MixOutput = { mixType?: string; itemId?: string; qcRequired?: boolean; toleranceText?: string }
type Item = { itemId: string; sku: string; kind: string; unit: string; name: string }

export function MixOutputs({ rows = [], items, update }: {
  rows?: MixOutput[]; items: Item[]; update?: (next: MixOutput[]) => void
}) {
  if (!update) return rows.length ? <>{rows.map(row => {
    const item = items.find(entry => entry.itemId === row.itemId?.toLowerCase())
    const suspension = item ? item.name + ' · ' + item.sku : row.itemId
    return <p key={row.mixType}>{row.mixType} · Суспензия {suspension} · ОТК {row.qcRequired === undefined
      ? 'не указан' : row.qcRequired ? 'нужен' : 'не нужен'} · Допуск {row.toleranceText ?? 'не задан'}</p>
  })}</> : <p>Выход суспензии и ОТК не указаны</p>
  return <fieldset>
    <legend>Выходы замеса</legend>
    {rows.map((row, index) => {
      const edit = (patch: MixOutput) => update(rows.map((entry, i) => i === index ? { ...row, ...patch } : entry))
      return <div key={index} className="plan-row">
        <label>Вид замеса<input maxLength={80} value={row.mixType ?? ''}
          onChange={event => edit({ mixType: event.target.value || undefined })} /></label>
        <label>Выходная суспензия<select value={row.itemId?.toLowerCase() ?? ''}
          onChange={event => edit({ itemId: event.target.value || undefined })}>
          <option value="">Выберите полуфабрикат</option>
          {items.filter(item => item.kind === 'intermediate').map(item =>
            <option key={item.itemId} value={item.itemId}>{item.name} · {item.sku} · {item.unit}</option>)}
        </select></label>
        <label>Обязателен ОТК<select value={String(row.qcRequired ?? '')}
          onChange={event => edit({ qcRequired: event.target.value === '' ? undefined : event.target.value === 'true' })}>
          <option value="">Не указано</option><option value="true">Да</option><option value="false">Нет</option>
        </select></label>
        <label>Допуск расхождения массы (дословно, если задан)<textarea maxLength={1000} value={row.toleranceText ?? ''}
          onChange={event => edit({ toleranceText: event.target.value || undefined })} /></label>
        <button type="button" className="secondary" onClick={() => update(rows.filter((_, i) => i !== index))}>Убрать выход</button>
      </div>
    })}
    {rows.length < 32 && <button type="button" className="secondary" onClick={() => update([...rows, {}])}>Добавить выход замеса</button>}
  </fieldset>
}
