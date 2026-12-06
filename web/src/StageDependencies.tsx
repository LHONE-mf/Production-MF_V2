export type StageDependency = { predecessor?: string; successor?: string }

export function StageDependenciesSummary({ dependencies }: { dependencies?: StageDependency[] }) {
  if (dependencies === undefined) return <p>Обязательные зависимости стадий неизвестны.</p>
  if (dependencies.length === 0) return <p>Обязательных зависимостей стадий нет.</p>
  return <ul>{dependencies.map((edge, index) =>
    <li key={index}>{edge.predecessor} → {edge.successor}</li>)}</ul>
}

export function StageDependenciesEditor({ dependencies, stages, update, disabled }: {
  dependencies?: StageDependency[]; stages: string[]; update: (next: StageDependency[]) => void; disabled?: boolean
}) {
  const rows = dependencies ?? []
  const options = [...new Set(stages.filter(stage => stage.trim()))]
  return <fieldset disabled={disabled}>
    <legend>Обязательные зависимости стадий</legend>
    {dependencies === undefined
      ? <button type="button" className="secondary" onClick={() => update([])}>Подтвердить отсутствие зависимостей</button>
      : rows.length === 0 && <p>Обязательных зависимостей нет.</p>}
    {rows.map((row, index) => <div key={index} className="plan-row">
      {(['predecessor', 'successor'] as const).map(field => {
        const value = row[field]
        return <label key={field}>{field === 'predecessor' ? 'Предшественник' : 'Преемник'}
          <select value={value ?? ''} onChange={event => update(rows.map((entry, i) =>
            i === index ? { ...entry, [field]: event.target.value || undefined } : entry))}>
            <option value="">Выберите стадию</option>
            {value && !options.includes(value) && <option value={value}>{value} (стадия изменена)</option>}
            {options.map(stage => <option key={stage} value={stage}>{stage}</option>)}
          </select>
        </label>
      })}
      <button type="button" className="secondary" onClick={() => update(rows.filter((_, i) => i !== index))}>Убрать зависимость</button>
    </div>)}
    {rows.length < 190 && options.length >= 2 && <button type="button" className="secondary"
      onClick={() => update([...rows, {}])}>Добавить зависимость</button>}
  </fieldset>
}
