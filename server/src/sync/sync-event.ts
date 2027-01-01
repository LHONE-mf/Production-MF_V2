import { verify } from 'node:crypto'
import type { CatalogItem } from '../catalog.js'
import { proposedItemsSchema } from '../catalog.js'
import { canonicalJson, uuidPattern } from '../db.js'
import { draftPlanSchema } from '../documents/order-planning.js'
import type { OrderPlan } from '../documents/order-planning.js'
import type { Inbound } from '../inventory.js'
import { inboundPayloadSchema, signedInboundFields } from '../inventory.js'

const uuid = { type: 'string', pattern: uuidPattern }
const string = (maxLength: number, minLength = 0) => ({ type: 'string', maxLength, minLength, pattern: '^[^\\u0000\\uD800-\\uDFFF]*$' })
const integer = (maximum = 2_147_483_647) => ({ type: 'integer', minimum: 0, maximum })
const object = <T extends object>(properties: T, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
})
const deviceString = string(120, 1)
const signedPermitSchema = string(2048, 1)
const dateTime = { type: 'string', format: 'date-time' }
const specSchema = object({
  title: string(160), description: string(4000),
  proposedItems: proposedItemsSchema, orderPlan: draftPlanSchema,
  projectParameters: object({
    version: { const: 1 }, projectCode: string(120), notes: string(500),
  }, ['version']),
}, ['title', 'description'])
const editProperties = { baseRevision: integer(2_147_483_646), spec: specSchema }
export const editSchema = object(editProperties)
const payloadSchema = object({ draftId: uuid, ...editProperties })
const proofSchema = object({
  signedPermit: signedPermitSchema, anchorId: uuid, elapsedMillis: integer(Number.MAX_SAFE_INTEGER),
  bootMarker: { type: 'string', pattern: '^[0-9]{1,12}$' },
})
const eventFields = {
  envelopeVersion: { ...integer(), minimum: 1 }, eventId: uuid,
  authorId: uuid, deviceId: uuid, occurredAt: dateTime, offlineProof: proofSchema, deviceSignature: deviceString,
  files: { type: 'array', maxItems: 0 },
}
export const eventSchema = { oneOf: [
  object({
    ...eventFields, type: { const: 'draft_saved' }, dependencies: { type: 'array', items: uuid, maxItems: 1 },
    payload: payloadSchema,
  }, ['envelopeVersion', 'eventId', 'type', 'authorId', 'occurredAt', 'dependencies', 'files', 'payload']),
  object({
    ...eventFields, type: { const: 'inventory_inbound' }, dependencies: { type: 'array', maxItems: 0 },
    physicalActionId: uuid, payload: inboundPayloadSchema,
  }, ['envelopeVersion', 'eventId', 'type', 'authorId', 'deviceId', 'occurredAt', 'offlineProof',
    'deviceSignature', 'dependencies', 'files', 'physicalActionId', 'payload']),
] }
export const bootMarkerSchema = proofSchema.properties.bootMarker

export type Spec = {
  title: string; description: string; projectParameters?: { version: 1; projectCode?: string; notes?: string };
  proposedItems?: CatalogItem[]; orderPlan?: OrderPlan;
}
export type Edit = { baseRevision: number; spec: Spec }
type Proof = { signedPermit: string; anchorId: string; elapsedMillis: number; bootMarker: string }
type Envelope = {
  envelopeVersion: number; eventId: string; authorId: string; occurredAt: string;
  deviceId?: string; deviceSignature?: string; offlineProof?: Proof;
  dependencies: string[]; files: [];
}
export type DraftEvent = Envelope & { type: 'draft_saved'; payload: Edit & { draftId: string } }
export type InboundEvent = Envelope & { type: 'inventory_inbound'; physicalActionId: string; payload: Inbound }
export const ackSchema = object({
  ...eventFields, envelopeVersion: { const: 1 }, type: { const: 'operation_version_acknowledged' },
  versionId: uuid, startAuthorizationId: uuid, dependencies: { type: 'array', maxItems: 0 },
  payload: object({ operationId: uuid, versionId: uuid, reason: string(500, 1), completed: string(1000, 1),
    evidence: { type: 'object' } }),
})
export type VersionAck = Required<Envelope> & {
  type: 'operation_version_acknowledged'; versionId: string; startAuthorizationId: string
  payload: { operationId: string; versionId: string; reason: string; completed: string; evidence: object }
}
export type Event = DraftEvent | InboundEvent

export const orderDraftEnvelope = 3

export function supportsEventVersion(event: Event) {
  if (event.type === 'inventory_inbound') return event.envelopeVersion === 1 || event.envelopeVersion === 2
  return event.envelopeVersion === (event.payload.spec.orderPlan === undefined ? 1 : orderDraftEnvelope)
}

// The fixed field order and NUL separator are shared with Android. Text schemas exclude NUL.
export function signedDraftFields(event: DraftEvent): Buffer {
  const proof = event.offlineProof!
  const payload = event.payload
  const parameters = payload.spec.projectParameters
  const fields = [
    `mf-draft-event-v${event.envelopeVersion}`, event.envelopeVersion, event.eventId, event.type, event.authorId, event.deviceId, event.occurredAt,
    proof.signedPermit, proof.anchorId, proof.elapsedMillis, proof.bootMarker, event.dependencies[0] ?? '',
    payload.draftId, payload.baseRevision, payload.spec.title, payload.spec.description, parameters?.version ?? '',
    parameters?.projectCode === undefined ? '0' : '1', parameters?.projectCode ?? '',
    parameters?.notes === undefined ? '0' : '1', parameters?.notes ?? '',
  ]
  const items = payload.spec.proposedItems
  if (items) {
    fields.push('proposedItems', items.length)
    for (const item of items) fields.push(item.itemId, item.sku, item.name, item.kind, item.unit)
  }
  if (event.envelopeVersion === orderDraftEnvelope) {
    fields.push('orderPlan', canonicalJson(payload.spec.orderPlan))
  }
  return Buffer.from(fields.join('\0'), 'utf8')
}

export function signedEventFields(event: Event | ReserveEvent | VersionAck): Buffer {
  if (event.type === 'operation_version_acknowledged' || event.type === 'reserve_released' || event.type === 'accounting_adjusted' || event.type === 'conflict_reviewed' || event.type === 'reserve_reconciled' || event.type === 'material_consumed') {
    const { deviceSignature, ...envelope } = event
    return Buffer.from(canonicalJson(envelope))
  }
  if (event.type === 'draft_saved') return signedDraftFields(event)
  const proof = event.offlineProof!
  return Buffer.from([
    `mf-inventory-inbound-v${event.envelopeVersion}`, event.envelopeVersion, event.eventId, event.type, event.authorId, event.deviceId,
    event.occurredAt, proof.signedPermit, proof.anchorId, proof.elapsedMillis, proof.bootMarker,
    event.physicalActionId, ...signedInboundFields(event.payload, event.envelopeVersion),
  ].join('\0'), 'utf8')
}

const amount = { type: 'string', maxLength: 36, pattern: '^(0|[1-9][0-9]*)([.][0-9]+)?$' }
const reserveFields = {
  ...eventFields, envelopeVersion: { const: 1 },
  versionId: uuid, startAuthorizationId: uuid,
  dependencies: { type: 'array', items: uuid, minItems: 1, maxItems: 1 },
}
export const pushSchema = { oneOf: [...eventSchema.oneOf, object({
  ...reserveFields, type: { const: 'reserve_released' },
  payload: object({
    reservationId: uuid, reconciliationEventId: uuid, conflictId: uuid, reason: string(1000, 1),
    snapshot: { type: 'string', pattern: '^[a-f0-9]{64}$' }, accountingOnly: { const: true },
    sources: { type: 'array', items: uuid }, variants: { type: 'array', items: uuid },
  }),
}, ['envelopeVersion', 'eventId', 'type', 'authorId', 'occurredAt', 'dependencies', 'files',
  'versionId', 'startAuthorizationId', 'payload']), object({
  ...reserveFields, type: { const: 'accounting_adjusted' }, physicalActionId: uuid,
  payload: object({
    reservationId: uuid, conflictId: uuid, reviewEventId: uuid, reason: string(1000, 1),
    spec: object({
      ackId: uuid, measurementId: uuid, drawId: uuid, operationId: uuid, positionId: uuid,
      snapshot: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      inclusion: { enum: ['included', 'not_included'] }, unit: string(32, 1),
      physicalBefore: amount, measured: amount, difference: amount, physicalAfter: amount,
      reserveBefore: amount, reserveAfter: amount, consumedBefore: amount, quantity: amount, consumedAfter: amount,
    }),
  }),
}, ['envelopeVersion', 'eventId', 'type', 'authorId', 'occurredAt', 'dependencies', 'files',
  'versionId', 'startAuthorizationId', 'physicalActionId', 'payload']), object({
  ...reserveFields, type: { const: 'conflict_reviewed' },
  payload: object({
    reservationId: uuid, conflictId: uuid, reason: string(1000, 1),
    evidence: object({
      measurementId: uuid, drawId: uuid, physicalActionId: uuid,
      snapshot: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      checks: string(2000, 1), qualityAndTraceability: string(1000, 1),
      inclusion: { enum: ['included', 'not_included', 'physical_check_required'] },
    }),
  }),
}, ['envelopeVersion', 'eventId', 'type', 'authorId', 'occurredAt', 'dependencies', 'files',
  'versionId', 'startAuthorizationId', 'payload']), object({
  ...reserveFields, type: { const: 'material_consumed' }, physicalActionId: uuid,
  payload: object({
    operationId: uuid, reservationId: uuid, positionId: uuid, lotId: uuid, handlingUnitId: uuid,
    unit: string(32, 1), expectedReservedRemaining: amount, quantity: amount,
    remainingObserved: amount, lossObserved: { const: '0' },
  }),
}), object({
  ...reserveFields, type: { const: 'reserve_reconciled' },
  payload: object({
    reservationId: uuid, reason: string(1000, 1), unit: string(32, 1),
    physicalQuantity: amount, reservedRemaining: amount, actualRemaining: amount,
    stage: { enum: ['measured', 'acknowledged'] },
  }),
}, ['envelopeVersion', 'eventId', 'type', 'authorId', 'occurredAt', 'dependencies', 'files',
  'versionId', 'startAuthorizationId', 'payload'])] }

export type Reconciliation = Envelope & {
  type: 'reserve_reconciled'; versionId: string; startAuthorizationId: string
  payload: { reservationId: string; reason: string; unit: string; physicalQuantity: string
    reservedRemaining: string; actualRemaining: string; stage: 'measured' | 'acknowledged' }
}

export type LateConsumption = Envelope & {
  type: 'material_consumed'; versionId: string; startAuthorizationId: string; physicalActionId: string
  payload: { operationId: string; reservationId: string; positionId: string; lotId: string; handlingUnitId: string
    unit: string; expectedReservedRemaining: string; quantity: string; remainingObserved: string; lossObserved: '0' }
}
export type ConflictReview = Envelope & {
  type: 'conflict_reviewed'; versionId: string; startAuthorizationId: string
  payload: { reservationId: string; conflictId: string; reason: string
    evidence: { measurementId: string; drawId: string; physicalActionId: string; snapshot: string
      checks: string; qualityAndTraceability: string; inclusion: 'included' | 'not_included' | 'physical_check_required' } }
}
export type Adjustment = Envelope & {
  type: 'accounting_adjusted'; versionId: string; startAuthorizationId: string; physicalActionId: string
  payload: { reservationId: string; conflictId: string; reviewEventId: string; reason: string
    spec: Record<string, string> }
}
export type DisputeRelease = Envelope & {
  type: 'reserve_released'; versionId: string; startAuthorizationId: string
  payload: { reservationId: string; reconciliationEventId: string; conflictId: string; reason: string
    snapshot: string; accountingOnly: true; sources: string[]; variants: string[] }
}
export type ReserveEvent = DisputeRelease | Adjustment | Reconciliation | LateConsumption | ConflictReview

export function validEventSignature(event: Event | ReserveEvent | VersionAck, key: Buffer) {
  const signature = Buffer.from(event.deviceSignature ?? '', 'base64')
  return signature.toString('base64') === event.deviceSignature &&
    verify('sha256', signedEventFields(event), { key, type: 'spki', format: 'der' }, signature)
}
