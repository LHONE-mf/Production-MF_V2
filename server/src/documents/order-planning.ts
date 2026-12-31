import { uuidPattern } from '../db.js'

const uuid = { type: 'string', pattern: uuidPattern }
const text = (maxLength: number) => ({
  type: 'string', minLength: 1, maxLength, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000\\uD800-\\uDFFF]+$',
})
const object = <T extends object>(properties: T, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false })
const list = <T extends object>(items: T, maxItems: number) => ({ type: 'array', items, maxItems })
const quantity = { type: 'string', maxLength: 36, pattern: '^([1-9][0-9]*(\\.[0-9]+)?|0\\.[0-9]*[1-9][0-9]*)$' }
const decimal = { type: 'string', maxLength: 36, pattern: '^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$' }
const resultKind = { enum: ['intermediate', 'finished'] }
const priority = { enum: ['low', 'normal', 'high'] }
const bool = { type: 'boolean' }
const stageDependency = object({ predecessor: text(80), successor: text(80) })
const stage = object({ stage: text(80), critical: bool, requirements: text(2500) })
const draftMaterial = object({ itemId: uuid, quantityPerBatch: quantity })
const material = object({ ...draftMaterial.properties, preparationRequired: bool }, draftMaterial.required)
export const preparationChangesSchema = list(object({ itemId: uuid, preparationRequired: { enum: [true, false, null] } }), 30)
export const mixingIndicator = { enum: ['viscosity', 'density', 'grind_fineness', 'dry_solids_fraction'] as const }
export type MixingIndicator = typeof mixingIndicator.enum[number]
const target = object({ field: text(100), unit: text(32), value: decimal, mixingIndicator }, ['field', 'unit', 'value'])
const criterion = object({ ...target.properties, comparison: { enum: ['min', 'max', 'equal'] }, method: text(250) },
  [...target.required, 'comparison', 'method'])
export const massInMilligrams = { mg: 1n, g: 1000n, kg: 1000000n, t: 1000000000n,
  'мг': 1n, 'г': 1000n, 'кг': 1000000n, 'т': 1000000000n } as const
export const recipeBasisSchema = object({ mass: quantity, unit: { enum: Object.keys(massInMilligrams) } })
const mixOutput = object({ mixType: text(80), itemId: uuid, qcRequired: bool, toleranceText: text(1000) },
  ['mixType', 'itemId', 'qcRequired'])
const batch = object({ mixType: text(80), count: { type: 'integer', minimum: 1, maximum: 1000000 }, mass: quantity, unit: text(32) }, ['count', 'mass', 'unit'])
const need = object({ itemId: uuid, quantity, unit: text(32) })
const selection = object({ positionId: uuid, quantity, unit: text(32) })

export const orderSourceSchema = { oneOf: [
  object({ type: { const: 'experimental' } }),
  object({ type: { const: 'card' }, cardId: uuid, versionId: uuid }, ['type', 'cardId']),
  object({ type: { const: 'copy' }, orderId: uuid }),
] }

export const orderPlanSchema = object({
  source: orderSourceSchema,
  result: object({ kind: resultKind, itemId: uuid, quantity, unit: text(32), format: text(80) }, []),
  priority, dueDate: { type: 'string', format: 'date' },
  requirements: object({
    construction: text(1000), operations: list(stage, 20), stageDependencies: list(stageDependency, 190), materials: list(material, 30), targets: list(target, 32),
    mixOutputs: list(mixOutput, 32), criteria: list(criterion, 32), recipeBasis: recipeBasisSchema,
  }, []),
  route: object({ mixing: bool, mixingStage: stage.properties.stage, batches: list(batch, 32), needs: list(need, 32),
    selections: list(selection, 32) }, []),
}, [])

const optionalRows = <T extends { properties: object }>(schema: T, maxItems: number) =>
  list({ ...schema, required: [] }, maxItems)

export const draftPlanSchema = object({
  ...orderPlanSchema.properties,
  source: { oneOf: [
    object({ type: { const: 'experimental' } }),
    object({ type: { const: 'card' }, cardId: uuid, versionId: uuid }, ['type']),
    object({ type: { const: 'copy' }, orderId: uuid }, ['type']),
  ] },
  requirements: object({
    construction: text(1000), operations: optionalRows(stage, 20), stageDependencies: optionalRows(stageDependency, 190), materials: optionalRows(draftMaterial, 30),
    mixOutputs: optionalRows(mixOutput, 32), targets: optionalRows(target, 32), criteria: optionalRows(criterion, 32),
  }, []),
  route: object({ mixing: bool, batches: optionalRows(batch, 32), needs: optionalRows(need, 32),
    selections: optionalRows(selection, 32) }, []),
}, [])

export function incompletePlanRows(plan: OrderPlan) {
  const { requirements, route } = plan
  const rows = [
    { label: 'Стадии маршрута', entries: requirements?.operations, fields: stage.required },
    { label: 'Зависимости стадий', entries: requirements?.stageDependencies, fields: stageDependency.required },
    { label: 'Рецептура', entries: requirements?.materials, fields: material.required },
    { label: 'Целевые параметры', entries: requirements?.targets, fields: target.required },
    { label: 'Критерии качества', entries: requirements?.criteria, fields: criterion.required },
    { label: 'Выходы замеса', entries: requirements?.mixOutputs, fields: mixOutput.required },
    { label: 'Замесы', entries: route?.batches, fields: batch.required },
    { label: 'Потребность в полуфабрикатах', entries: route?.needs, fields: need.required },
    { label: 'Выбранные полуфабрикаты', entries: route?.selections, fields: selection.required },
  ]
  return rows.flatMap(({ label, entries, fields }) => (entries ?? []).flatMap((entry, index) =>
    fields.every(field => Object.hasOwn(entry, field)) ? [] : [label + ' №' + (index + 1)]))
}

export type OrderSource =
  | { type: 'experimental' }
  | { type: 'card'; cardId: string; versionId?: string }
  | { type: 'copy'; orderId: string }

type OrderResult = { kind: 'intermediate' | 'finished'; itemId: string; quantity: string; unit: string; format: string }
type Target = { mixingIndicator?: MixingIndicator; field: string; unit: string; value: string }
type Stage = { stage: string; critical: boolean; requirements: string }
type Material = { itemId: string; quantityPerBatch: string; preparationRequired?: boolean }

export type PreparationChange = { itemId: string; preparationRequired: boolean | null }

// A revision may echo a hidden flag or omit it. Only a separate, matching instruction changes it.
// A snapshot copied from another document must already agree: never patch its source.
export function protectPreparation(base: Material[] = [], rows: Material[] = [], changes: PreparationChange[] = [],
  invalid: (message: string) => never, mode: 'edit' | 'copy' = 'edit',
) {
  const prior = new Map(base.map(row => [row.itemId.toLowerCase(), row.preparationRequired]))
  const intent = new Map(changes.map(change => [change.itemId.toLowerCase(), change.preparationRequired]))
  if (intent.size !== changes.length) invalid('Изменение подготовки для материала указано несколько раз')
  const result = rows.map(row => {
    const id = row.itemId.toLowerCase()
    const previous = prior.get(id)
    if (intent.has(id)) {
      if (intent.get(id) !== (row.preparationRequired ?? null)) invalid('Изменение подготовки не совпадает с рецептурой')
      intent.delete(id)
    } else if (row.preparationRequired !== previous) {
      if (mode === 'edit' && row.preparationRequired === undefined) return { ...row, preparationRequired: previous }
      invalid('Явно подтвердите изменение подготовки материала')
    }
    return row
  })
  if (intent.size) invalid('Материал для изменения подготовки отсутствует в рецептуре')
  return result
}

type Need = { itemId: string; quantity: string; unit: string }
export type StageDependency = { predecessor: string; successor: string }

export function stageGraphIssue(stages: string[], dependencies: StageDependency[]): string | undefined {
  const next = new Map(stages.map(stage => [stage, new Set<string>()]))
  const incoming = new Map(stages.map(stage => [stage, 0]))
  for (const { predecessor, successor } of dependencies) {
    const successors = next.get(predecessor)
    if (!successors || !next.has(successor)) return 'Зависимость ссылается на неизвестную стадию'
    if (successors.has(successor)) return 'Зависимость стадий указана несколько раз'
    successors.add(successor)
    incoming.set(successor, incoming.get(successor)! + 1)
  }
  const ready = stages.filter(stage => incoming.get(stage) === 0)
  for (let index = 0; index < ready.length; index++) {
    for (const stage of next.get(ready[index])!) {
      const remaining = incoming.get(stage)! - 1
      incoming.set(stage, remaining)
      if (remaining === 0) ready.push(stage)
    }
  }
  if (ready.length !== stages.length) return 'Зависимости стадий образуют цикл'
}

type MixOutput = { mixType: string; itemId: string; qcRequired: boolean; toleranceText?: string }

export function mixOutputIssue(outputs: MixOutput[], catalog: Map<string, { kind: string; unit: string }>) {
  const names = new Set<string>()
  for (const output of outputs) {
    const name = output.mixType.trim().toLowerCase()
    if (names.has(name) || output.mixType !== output.mixType.trim()) return 'Укажите разные виды замеса без пробелов по краям'
    names.add(name)
    const item = catalog.get(output.itemId.toLowerCase())
    if (item?.kind !== 'intermediate' || !Object.hasOwn(massInMilligrams, item.unit)) {
      return 'Для суспензии выберите полуфабрикат своей организации с единицей массы'
    }
  }
}

export type Requirements = {
  mixOutputs?: MixOutput[];
  construction?: string; operations?: Stage[]; stageDependencies?: StageDependency[]; materials?: Material[]; targets?: Target[];
  recipeBasis?: { mass: string; unit: keyof typeof massInMilligrams };
  criteria?: (Target & { comparison: 'min' | 'max' | 'equal'; method: string })[];
}
type Route = {
  mixing?: boolean; mixingStage?: string; batches?: { mixType?: string; count: number; mass: string; unit: string }[];
  needs?: Need[]; selections?: { positionId: string; quantity: string; unit: string }[];
}

export type OrderPlan = {
  source?: OrderSource; result?: Partial<OrderResult>; priority?: 'low' | 'normal' | 'high'; dueDate?: string;
  requirements?: Requirements; route?: Route;
}
