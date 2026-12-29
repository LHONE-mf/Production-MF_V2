import { indicatorNames } from '../mixing/indicators'
import type { CatalogItem } from '../warehouse-model'

export type Fields = Record<string, string | boolean | number | undefined>
export type Field = { key: string; label: string; kind?: 'check' | 'count' | 'item' | 'comparison' | 'decimal' | 'indicator' }
export const targetFields: Field[] = [
  { key: 'field', label: 'Показатель' }, { key: 'value', label: 'Значение', kind: 'decimal' }, { key: 'unit', label: 'Единица' },
]
export const qualityFields: Field[] = [
  ...targetFields, { key: 'comparison', label: 'Правило сравнения', kind: 'comparison' }, { key: 'method', label: 'Метод проверки' },
]
export const comparisonLabels: Record<string, string> = { min: 'Не меньше', max: 'Не больше', equal: 'Равно' }

export function PlanRows({ label, fields, rows, items, maximum, update }: {
  label: string; fields: Field[]; rows: Fields[]; items: CatalogItem[]; maximum: number; update: (next: Fields[]) => void
}) {
  return <fieldset>
    <legend>{label}</legend>
    {rows.map((entry, index) => {
      const fieldValue = (name: string, value: string | boolean | number | undefined) => {
        const next = { ...entry, [name]: value }
        if (name === 'itemId' && value !== entry.itemId) delete next.preparationRequired
        update(rows.map((row, i) => i === index ? next : row))
      }
      return <div key={index} className="plan-row">
        {fields.map(field => {
          const value = entry[field.key]
          if (field.kind === 'check') return <label className="checkbox" key={field.key}>
            <input type="checkbox" checked={Boolean(value)} onChange={event => fieldValue(field.key, event.target.checked)} />{field.label}
          </label>
          if (field.kind === 'item' || field.kind === 'comparison' || field.kind === 'indicator') {
            const options = field.kind === 'item' ? items.map(item => [item.itemId, item.name + ' · ' + item.unit]) : Object.entries(field.kind === 'indicator' ? indicatorNames : comparisonLabels)
            return <label key={field.key}>{field.label}<select value={String(value ?? '')}
              onChange={event => fieldValue(field.key, event.target.value || undefined)}>
              <option value="">Выберите</option>
              {options.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
            </select></label>
          }
          return <label key={field.key}>{field.label}<input
            type={field.kind === 'count' ? 'number' : 'text'} min={field.kind === 'count' ? '1' : undefined}
            inputMode={field.kind === 'decimal' ? 'decimal' : undefined}
            value={typeof value === 'boolean' ? '' : value ?? ''} onChange={event => {
              const next = event.target.value
              fieldValue(field.key, !next ? undefined : field.kind === 'count' ? Number(next) : field.kind === 'decimal' ? next.replace(',', '.') : next)
            }} />
          </label>
        })}
        <button type="button" className="secondary" onClick={() => update(rows.filter((_, i) => i !== index))}>Убрать строку</button>
      </div>
    })}
    {rows.length < maximum && <button type="button" className="secondary"
      onClick={() => update([...rows, fields.some(field => field.kind === 'check') ? { critical: false } : {}])}>Добавить строку</button>}
  </fieldset>
}
