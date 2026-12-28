import { massInMilligrams } from '../documents/order-planning.js'
import type { OrderPlan } from '../documents/order-planning.js'

// Plan quantities are positive decimal strings of at most 36 characters.
const scale = 10n ** 36n

function scaled(value: string) {
  const [whole, fractional = ''] = value.split('.')
  return BigInt(whole) * scale + BigInt(fractional.padEnd(36, '0'))
}

export function sameQuantity(left: string, right: string) {
  return scaled(left) === scaled(right)
}

export function matchesPlannedMixingQuantity(batch: { mass: string; unit: string }, quantity: string, unit: string) {
  if (!Object.hasOwn(massInMilligrams, unit) || !Object.hasOwn(massInMilligrams, batch.unit)) return false
  const factor = massInMilligrams[unit as keyof typeof massInMilligrams]
  const plannedFactor = massInMilligrams[batch.unit as keyof typeof massInMilligrams]
  return scaled(quantity) * factor === scaled(batch.mass) * plannedFactor
}

function finiteDecimal(numerator: bigint, denominator: bigint) {
  let a = numerator
  let b = denominator
  while (b) [a, b] = [b, a % b]
  let reduced = denominator / a
  for (const factor of [2n, 5n]) {
    while (reduced % factor === 0n) reduced /= factor
  }
  if (reduced !== 1n) return undefined

  const whole = numerator / denominator
  let rest = numerator % denominator
  let fractional = ''
  while (rest) {
    rest *= 10n
    fractional += String(rest / denominator)
    rest %= denominator
  }
  return fractional ? whole + '.' + fractional : String(whole)
}

export function rawMaterialDemand(plan: OrderPlan) {
  const basis = plan.requirements?.recipeBasis
  const batches = plan.route?.batches
  const materials = plan.requirements?.materials
  if (!basis || !plan.route?.mixing || !batches?.length || !materials?.length) {
    return { error: 'Для расчёта утвердите план замесов и рецептуру с базовой массой' } as const
  }

  const plannedMass = batches.reduce((total, batch) =>
    total + scaled(batch.mass) * massInMilligrams[batch.unit as keyof typeof massInMilligrams] * BigInt(batch.count), 0n)
  const baseMass = scaled(basis.mass) * massInMilligrams[basis.unit]
  const lines = []
  for (const material of materials) {
    const quantity = finiteDecimal(scaled(material.quantityPerBatch) * plannedMass, scale * baseMass)
    if (quantity === undefined) return { error: 'Точное количество не представимо десятичной строкой. Правило округления не согласовано' } as const
    lines.push({ itemId: material.itemId.toLowerCase(), quantity })
  }
  return { lines } as const
}
