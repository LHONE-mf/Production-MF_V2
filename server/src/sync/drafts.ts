import { registerVersionAck, type PreviewMix } from './version-ack.js'
import { investigation } from './investigation.js'
import { reconcile, reconciliationPosition, reconciliationInbox } from './reserve-reconciliation.js'
import { personalAssignments } from '../orders/workshop-queue.js'
import { randomUUID, timingSafeEqual, verify } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, lockOrganization, transaction, uuidPattern } from '../db.js'
import type { Environment } from '../db.js'
import { receiptFields, applyTransferReceipt, canReceiveAt, mayReceiveTransfer } from '../orders/warehouse-transfer-receipts.js'
import type { ReceiptAmounts, TransferReceiptEvent } from '../orders/warehouse-transfer-receipts.js'
import { registerPrivateBackups } from './private-backups.js'
import type { PrivateBackupOptions } from './private-backups.js'
import { normalizeItem } from '../catalog.js'
import { applyInbound, webInboundSchema, canReadInventory, inventorySnapshot } from '../inventory.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { bootMarkerSchema, editSchema, pushSchema, orderDraftEnvelope, signedEventFields, supportsEventVersion } from './sync-event.js'
import type { VersionAck, DraftEvent, Edit, Event, InboundEvent, ReserveEvent, Spec } from './sync-event.js'

const day = 86_400_000
const uuid = { type: 'string', pattern: uuidPattern }
const string = (maxLength: number, minLength = 0) => ({ type: 'string', maxLength, minLength, pattern: '^[^\\u0000\\uD800-\\uDFFF]*$' })
const object = <T extends object>(properties: T, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
})
const cursorSchema = string(1024, 1)
const draftBodyLimit = 48 * 1024
const writeLimit = { rateLimit: { max: 180, timeWindow: '1 minute' } }

type StoredEvent = Event | TransferReceiptEvent | ReserveEvent
const eventAuditPrefix = (event: StoredEvent) => event.type === 'draft_saved' ? 'draft_event_' : event.type + '_'

type Draft = { draftId: string; revision: number; ownerId: string; updatedAt: string; spec: Spec }
type Permit = {
  permitId: string; authorId: string; deviceId: string; environment: Environment; instanceId: string;
  organizationId: string; approvalEpoch: number; scopeRevision: number; issuedAt: string; expiresAt: string;
  bootMarker: string; scopes: string[];
}
type Stream = 'regular' | 'critical'
type Receipt = {
  eventId: string; deliveryStatus: 'received'; processingStatus: 'received' | 'waiting_dependency' | 'applied' | 'conflict' | 'rejected';
  revision: number; receivedAt: string; reasonCode?: string; conflictId?: string;
}
type Change = { kind: 'permission' | 'draft'; action: 'upsert'; id: string; data: unknown }
type EventRow = {
  author_id: string; device_id: string | null; draft_id: string | null; original: string;
  original_hash: Buffer; scope_revision: string; received_at: Date;
}
type DraftSyncOptions = RouteAccess & PrivateBackupOptions & {
  receiptChanged: (org: string, author: string, device: string, epoch: string, revision: string) => void;
  syncEpoch: string; previewMix: PreviewMix;
  profile: (tx: PoolClient, access: AuthorizedActor) => Promise<unknown>;
}

const draftColumns = 'id AS "draftId", owner_id AS "ownerId", revision, spec, updated_at AS "updatedAt"'
const receiptColumns = `e.event_id AS "eventId", 'received' AS "deliveryStatus", p.status AS "processingStatus",
  p.revision, e.received_at AS "receivedAt", p.reason_code AS "reasonCode", p.conflict_id AS "conflictId"`
const draftPath = '/production-orders/drafts/:draftId'
const deliveryPrefix = 'draft-delivery.'
const scope = 'drafts.write'
const inboundScope = 'inventory.inbound'
const capturedInboundScope = 'inventory.inbound.v2'
const reconcileScope = 'reserve.reconcile'
const consumptionScope = 'material.consume'
const permissionFor = (event: Event | ReserveEvent) => event.type === 'reserve_reconciled' ? reconcileScope
  : event.type === 'material_consumed' ? consumptionScope
  : event.type === 'draft_saved' ? scope : inboundScope
const mayWriteEvent = (role: string, event: Event) => role === (event.type === 'draft_saved' ? 'chief' : 'warehouse')

export function registerDraftSync(api: FastifyInstance, hooks: DraftSyncOptions) {
  const { db, environment, instanceId, mac, fail, withAccess, command, profile } = hooks
  const denied = () => fail(403, 'permission_denied', 'Недостаточно полномочий')
  const notApproved = () => fail(403, 'device_not_approved', 'Требуется одобрение устройства')
  const notFound = () => fail(404, 'not_found', 'Запись не найдена')
  const badProof = () => fail(403, 'invalid_offline_proof', 'Не удалось подтвердить происхождение оригинала')
  const snapshotRequired = () => fail(409, 'snapshot_required', 'Требуется обновить локальную копию')
  const incompatible = () => fail(426, 'incompatible_version', 'Обновите приложение для синхронизации')

  function signValue(purpose: string, value: unknown) {
    const encoded = Buffer.from(JSON.stringify(value)).toString('base64url')
    return encoded + '.' + mac(purpose, encoded).toString('base64url')
  }

  function signedValue<T>(purpose: string, value: string): T | undefined {
    const [encoded, signature, extra] = value.split('.')
    if (!encoded || !signature || extra !== undefined || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(mac(purpose, encoded).toString('base64url')))) return
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T
  }

  function device(access: AuthorizedActor): string {
    return access.device_id ?? denied()
  }

  function deviceProof(event: Event | ReserveEvent, permitToken?: string) {
    const proof = event.offlineProof ?? badProof()
    const permit = signedValue<Permit>('draft-permit', proof.signedPermit) ?? badProof()
    if (permit.environment !== environment || permit.instanceId !== instanceId ||
        permit.authorId !== event.authorId || permit.deviceId !== event.deviceId ||
        !permit.scopes.includes(permissionFor(event)) || (permitToken && permitToken !== proof.signedPermit)) badProof()
    return permit
  }

  async function verifyOrigin(tx: PoolClient, event: Event | ReserveEvent | VersionAck, permit: Permit, allowRevoked = false) {
    const found = (await tx.query<{ status: string; public_key: Buffer }>(
      'SELECT status,public_key FROM devices WHERE org_id=$1 AND id=$2',
      [permit.organizationId, permit.deviceId],
    )).rows[0]
    if (!found || (!allowRevoked && found.status !== 'approved')) return notApproved()
    const signature = Buffer.from(event.deviceSignature ?? '', 'base64')
    if (signature.toString('base64') !== event.deviceSignature ||
        !verify('sha256', signedEventFields(event), { key: found.public_key, type: 'spki', format: 'der' }, signature)) badProof()
  }

  const readDraft = async (tx: PoolClient, org: string, owner: string, id: string) =>
    (await tx.query<Draft>(`SELECT ${draftColumns} FROM production_order_drafts
      WHERE org_id=$1 AND owner_id=$2 AND id=$3`, [org, owner, id])).rows[0]

  async function linkDevice(tx: PoolClient, org: string, owner: string, draft: Draft, deviceId: string) {
    await tx.query(`
      INSERT INTO draft_devices (org_id,owner_id,draft_id,device_id,first_revision)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [org, owner, draft.draftId, deviceId, draft.revision])
  }

  function cleanReceipt(row: Receipt) {
    const { reasonCode, conflictId, ...rest } = row
    return { ...rest, ...(reasonCode ? { reasonCode } : {}), ...(conflictId ? { conflictId } : {}) }
  }

  async function receipt(tx: PoolClient, org: string, author: string, eventId: string, filter?: {
    deviceId?: string; kinds: StoredEvent['type'][]; original?: boolean
  }) {
    const digest = filter?.original ? `, encode(e.original_hash,'hex') AS "originalSha256"` : ''
    const row = (await tx.query<Receipt>(`
      SELECT ${receiptColumns}${digest} FROM server_events e JOIN event_processing p USING (event_id)
      WHERE e.org_id=$1 AND e.author_id=$2 AND e.event_id=$3 AND ($4::uuid IS NULL OR e.device_id=$4)
        AND ($5::text[] IS NULL OR e.kind=ANY($5))`,
    [org, author, eventId, filter?.deviceId ?? null, filter?.kinds ?? null])).rows[0]
    return row ? cleanReceipt(row) : notFound()
  }

  async function receive(tx: PoolClient, org: string, event: StoredEvent, scopeRevision: string, original = JSON.stringify(event)) {
    const id = event.eventId.toLowerCase()
    const author = event.authorId
    const fingerprint = hashSecret(canonicalJson(event))
    const inserted = await tx.query(`
      INSERT INTO server_events (org_id,event_id,author_id,device_id,draft_id,dependency_id,original,original_hash,scope_revision,kind)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
    [org, id, author, event.deviceId ?? null, event.type === 'draft_saved' ? event.payload.draftId : null,
      event.dependencies[0] ?? null, original, fingerprint, scopeRevision, event.type])
    if (inserted.rowCount) {
      await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'received')", [id])
      await audit(tx, org, eventAuditPrefix(event) + 'received',
        { actor: author, device: event.deviceId, detail: { eventId: id } })
      return { status: 202, body: await receipt(tx, org, author, id) }
    }

    const existing = (await tx.query<EventRow>(`
      SELECT original_hash,device_id FROM server_events WHERE event_id=$1 AND org_id=$2 AND author_id=$3`,
    [id, org, author])).rows[0]
    if (!existing) return notFound()
    if (!existing.original_hash.equals(fingerprint)) {
      // The narrow channel is bound to the source device even when an ID is reused.
      if (existing.device_id !== (event.deviceId ?? null)) return notFound()
      const { rows } = await tx.query<{ id: string }>(`
        INSERT INTO event_variants (id,event_id,original,original_hash) VALUES ($1,$2,$3,$4)
        ON CONFLICT (event_id,original_hash) DO NOTHING RETURNING id`, [randomUUID(), id, original, fingerprint])
      const conflictId = rows[0]?.id ?? (await tx.query<{ id: string }>(
        'SELECT id FROM event_variants WHERE event_id=$1 AND original_hash=$2', [id, fingerprint],
      )).rows[0].id
      if (rows[0]) await audit(tx, org, eventAuditPrefix(event) + 'variant',
        { actor: author, device: event.deviceId, detail: { eventId: id, conflictId } })
      return { status: 409, body: { code: 'idempotency_mismatch', message: 'Сохранён вариант исходного события', conflictId } }
    }
    return { status: 200, body: await receipt(tx, org, author, id) }
  }

  async function process(org: string, author: string, id: string) {
    let notify: (() => void) | undefined
    const result = await transaction(db, async tx => {
      await lockOrganization(tx, org)
      const previous = await receipt(tx, org, author, id)
      if (!['received', 'waiting_dependency'].includes(previous.processingStatus)) return previous
      const row = (await tx.query<EventRow>(`
        SELECT * FROM server_events WHERE event_id=$1 AND org_id=$2 AND author_id=$3`, [id, org, author])).rows[0]
      const event = JSON.parse(row.original) as StoredEvent
      const current = (await tx.query<{
        role: string; blocked_at: Date | null; must_change_password: boolean; access_revision: string;
        approval_epoch: string | null; status: string | null;
      }>(`SELECT e.role,e.blocked_at,e.must_change_password,e.access_revision,d.approval_epoch,d.status
        FROM employees e LEFT JOIN devices d ON d.org_id=e.org_id AND d.id=$3
        WHERE e.org_id=$1 AND e.id=$2`, [org, author, row.device_id])).rows[0]

      async function finish(status: Receipt['processingStatus'], reason?: string) {
        if (previous.processingStatus === status && previous.reasonCode === reason) return previous
        const conflictId = status === 'conflict' ? id : null
        await tx.query(`UPDATE event_processing SET status=$2, revision=revision+1, reason_code=$3, conflict_id=$4
          WHERE event_id=$1`, [id, status, reason ?? null, conflictId])
        if (event.type === 'warehouse_transfer_receipt' && previous.processingStatus === 'waiting_dependency') {
          notify = () => hooks.receiptChanged(org, author, event.deviceId, event.approvalEpoch, row.scope_revision)
        }
        const auditKind = eventAuditPrefix(event)
        await audit(tx, org, auditKind + status, { actor: author, device: event.deviceId, reason, detail: { eventId: id } })
        return receipt(tx, org, author, id)
      }

      if (event.type === 'reserve_released' || event.type === 'accounting_adjusted' || event.type === 'conflict_reviewed' || event.type === 'reserve_reconciled' || event.type === 'material_consumed') return finish('conflict', 'version_stale')
      if (current.blocked_at) return finish('conflict', 'account_blocked')
      const allowed = event.type === 'warehouse_transfer_receipt' ? mayReceiveTransfer(current.role) && current.status === 'approved' && current.approval_epoch === event.approvalEpoch : mayWriteEvent(current.role, event)
      if (!allowed || current.must_change_password || current.access_revision !== row.scope_revision) {
        return finish('conflict', 'permission_denied')
      }

      if (event.type === 'warehouse_transfer_receipt') {
        const conflict = await applyTransferReceipt(tx, org, event, row.original)
        if (conflict === 'dependency_missing') return finish('waiting_dependency', conflict)
        return conflict ? finish('conflict', conflict) : finish('applied')
      }

      let estimatedTime: number | undefined
      let issuedAt: number | undefined
      let capturedInbound = false
      if (row.device_id) {
        const permit = deviceProof(event)
        const proof = event.offlineProof!
        if (current.status !== 'approved' || Number(current.approval_epoch) !== permit.approvalEpoch) {
          return finish('conflict', 'device_not_approved')
        }
        capturedInbound = permit.scopes.includes(capturedInboundScope)
        issuedAt = Date.parse(permit.issuedAt)
        estimatedTime = issuedAt + proof.elapsedMillis
        if (proof.anchorId !== permit.permitId || proof.bootMarker !== permit.bootMarker || proof.elapsedMillis >= day ||
            Date.parse(event.occurredAt) !== estimatedTime || estimatedTime > row.received_at.getTime() + 15_000) {
          return finish('conflict', 'invalid_offline_proof')
        }
      }
      if (event.type === 'inventory_inbound') {
        const arrival = Date.parse(event.payload.arrivedAt)
        const occurred = Date.parse(event.occurredAt)
        const uncertainty = event.payload.anchorUncertaintyMillis ?? 0
        const earliestBound = Math.max(issuedAt ?? occurred, occurred - uncertainty)
        const captured = event.envelopeVersion === 2 && event.payload.arrivalAtCapture && arrival === occurred &&
          (!row.device_id || capturedInbound && estimatedTime === occurred && uncertainty > 0 && earliestBound <= +row.received_at)
        const earliest = !captured ? undefined : row.device_id ? new Date(earliestBound) : event.payload.arrivedAt
        const latest = row.device_id && captured ? new Date(Math.min(+row.received_at, occurred + 1)) : earliest
        const conflict = await applyInbound(tx, event.payload, org, author, id, event.physicalActionId, earliest, latest)
        return conflict ? finish('conflict', conflict) : finish('applied')
      }
      const dependency = event.dependencies[0]?.toLowerCase()
      if (dependency) {
        if (dependency === id) return finish('conflict', 'version_stale')
        const prior = (await tx.query<{ status: Receipt['processingStatus']; original: string }>(`
          SELECT p.status,e.original FROM event_processing p JOIN server_events e USING (event_id)
          WHERE e.event_id=$1 AND e.org_id=$2 AND e.author_id=$3 AND e.draft_id=$4`,
        [dependency, org, author, row.draft_id])).rows[0]
        if (!prior || prior.status === 'received' || prior.status === 'waiting_dependency') {
          return finish('waiting_dependency', 'dependency_missing')
        }
        if (prior.status !== 'applied' || (JSON.parse(prior.original) as DraftEvent).payload.baseRevision + 1 !== event.payload.baseRevision) {
          return finish('conflict', 'version_stale')
        }
      }

      const { baseRevision, spec } = event.payload
      const found = (await tx.query<{ org_id: string; owner_id: string; revision: number; event_id: string; spec: Spec }>(
        'SELECT org_id,owner_id,revision,event_id,spec FROM production_order_drafts WHERE id=$1', [row.draft_id],
      )).rows[0]
      if (found && (found.org_id !== org || found.owner_id !== author)) return finish('rejected', 'not_found')
      if ((found?.revision ?? 0) !== baseRevision || (dependency && found?.event_id !== dependency)) {
        return finish('conflict', 'version_stale')
      }
      if (found?.spec.orderPlan && !spec.orderPlan) return finish('conflict', 'incompatible_version')
      // A C1 editor omits this field. Explicit [] is the only way to clear it.
      const proposedItems = spec.proposedItems?.map(normalizeItem) ?? found?.spec.proposedItems
      if (proposedItems && (new Set(proposedItems.map(item => item.itemId)).size !== proposedItems.length ||
          new Set(proposedItems.map(item => item.sku.toLowerCase())).size !== proposedItems.length)) {
        return finish('conflict', 'item_conflict')
      }
      const updatedSpec = proposedItems ? { ...spec, proposedItems } : spec
      const persisted = await tx.query<Draft>(`
        INSERT INTO production_order_drafts (org_id,id,owner_id,revision,spec,updated_at,event_id)
        VALUES ($1,$2,$3,$4,$5,clock_timestamp(),$6)
        ON CONFLICT (id) DO UPDATE SET revision=EXCLUDED.revision,spec=EXCLUDED.spec,
          updated_at=EXCLUDED.updated_at,event_id=EXCLUDED.event_id
          WHERE production_order_drafts.org_id=EXCLUDED.org_id AND production_order_drafts.owner_id=EXCLUDED.owner_id
        RETURNING ${draftColumns}`, [org, row.draft_id, author, baseRevision + 1, updatedSpec, id])
      const draft = persisted.rows[0]
      if (!draft) return finish('rejected', 'not_found')
      if (row.device_id) await linkDevice(tx, org, author, draft, row.device_id)
      // Writers hold the existing organization transaction lock. Sequences are private to the author.
      await tx.query(`
        INSERT INTO server_changes (org_id,owner_id,sequence,draft_id,draft_revision,data)
        SELECT $1,$2,COALESCE(MAX(sequence),0)+1,$3,$4,$5 FROM server_changes WHERE org_id=$1 AND owner_id=$2`,
      [org, author, draft.draftId, draft.revision, draft])
      return finish('applied')
    })
    notify?.()
    return result
  }

  // The database is the queue. A listener restarts pending work after a process crash,
  // while a sender replay can obtain an updated receipt immediately.
  let timer: ReturnType<typeof setInterval> | undefined
  let sweep: Promise<void> | undefined
  async function processPending() {
    const { rows } = await db.query<{ org_id: string; author_id: string; event_id: string }>(`
      SELECT e.org_id,e.author_id,e.event_id FROM event_processing p JOIN server_events e USING (event_id)
      WHERE e.kind <> 'operation_version_acknowledged' AND p.status IN ('received', 'waiting_dependency') AND (p.status='received' OR EXISTS (
        SELECT 1 FROM server_events d JOIN event_processing q USING (event_id)
        WHERE d.event_id=e.dependency_id AND d.org_id=e.org_id
          AND (e.kind='warehouse_transfer_receipt' OR (d.author_id,d.draft_id)=(e.author_id,e.draft_id))
          AND q.status IN ('applied','rejected','conflict')
      ))
      ORDER BY e.received_at,e.event_id LIMIT 25`)
    for (const event of rows) {
      try {
        await process(event.org_id, event.author_id, event.event_id)
      } catch {
        api.log.warn('Event processing will retry')
      }
    }
  }

  api.addHook('onListen', async () => {
    function tick() {
      if (sweep) return
      sweep = processPending().catch(() => api.log.warn('Event queue unavailable')).finally(() => { sweep = undefined })
    }
    tick()
    timer = setInterval(tick, 5_000).unref()
  })
  api.addHook('preClose', async () => {
    clearInterval(timer)
    await sweep
  })

  const restoredDelivery = registerPrivateBackups(api, hooks, async (tx, event, org, allowRevoked) => {
    const permit = deviceProof(event)
    if (permit.organizationId !== org) return badProof()
    await verifyOrigin(tx, event, permit, allowRevoked)
    return String(permit.scopeRevision)
  })

  function deliveryToken(request: FastifyRequest) {
    const header = request.headers.authorization
    if (header?.startsWith('Bearer ' + deliveryPrefix)) return header.slice(7 + deliveryPrefix.length) || badProof()
  }

  // Save exact UTF-8 request text alongside the canonical fingerprint, only for signed routes.
  const originals = new WeakMap<FastifyRequest, string>()
  void api.register(async events => {
    events.removeContentTypeParser('application/json')
    const parseJson = events.getDefaultJsonParser('error', 'error')
    events.addContentTypeParser('application/json', { parseAs: 'string' }, (request, raw, done) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      originals.set(request, text)
      parseJson(request, text, done)
    })
    registerVersionAck(events, hooks, verifyAck, hooks.previewMix, originals)
    events.post<{ Body: Event | ReserveEvent }>('/sync/events', { config: writeLimit, bodyLimit: draftBodyLimit, schema: { body: pushSchema } }, async (request, reply) => {
      const event = request.body
      if (event.type === 'reserve_released' || event.type === 'accounting_adjusted' || event.type === 'conflict_reviewed' || event.type === 'reserve_reconciled' || event.type === 'material_consumed') {
        const outcome = await withAccess(request, 'write', 'active', async (tx, access) => {
          const late = event.type === 'material_consumed'
          const measured = event.type === 'reserve_reconciled' && event.payload.stage === 'measured'
          if (access.role !== (late ? 'operator' : measured ? 'supervisor' : 'chief') || access.employee_id !== event.authorId ||
              access.device_id !== (event.deviceId ?? null)) return denied()
          let uncertainTime = false
          if (late || measured) {
            const permit = deviceProof(event)
            const proof = event.offlineProof!
            const time = Date.parse(permit.issuedAt) + proof.elapsedMillis
            if (permit.organizationId !== access.org_id || permit.scopeRevision !== Number(access.access_revision) ||
                permit.approvalEpoch !== Number(access.approval_epoch) || proof.anchorId !== permit.permitId) return badProof()
            uncertainTime = proof.bootMarker !== permit.bootMarker || proof.elapsedMillis >= day ||
              Date.parse(event.occurredAt) !== time
            if (uncertainTime && !late) return badProof()
            await verifyOrigin(tx, event, permit)
          } else if (access.device_id || event.deviceSignature || event.offlineProof) return badProof()
          const line = await reconciliationPosition(tx, access, event.payload.reservationId, fail)
          const accepted = await receive(tx, access.org_id, event, access.access_revision, originals.get(request))
          if (accepted.status !== 202) return accepted
          await reconcile(tx, access, event, line, fail, uncertainTime)
          return { status: 200, body: await receipt(tx, access.org_id, event.authorId, event.eventId) }
        })
        return reply.code(outcome.status).send(outcome.body)
      }
      if (!supportsEventVersion(event)) return incompatible()
      if (event.type === 'inventory_inbound' &&
          (event.envelopeVersion === 1) !== (typeof event.payload.inputCheckRequired === 'boolean')) {
        return fail(400, 'invalid_request', 'Формат поступления не соответствует версии события.')
      }
      const delivery = deliveryToken(request)
      let org: string
      let result: Awaited<ReturnType<typeof receive>>
      const restoredToken = request.headers.authorization?.match(/^Bearer restored-delivery\.([A-Za-z0-9_.-]+)$/i)?.[1]
      if (restoredToken) {
        const accepted = await restoredDelivery(request, restoredToken, event, originals.get(request) ?? '', receive)
        org = accepted.org
        result = accepted.result
      } else if (delivery) {
        const permit = deviceProof(event, delivery)
        org = permit.organizationId
        result = await transaction(db, async tx => {
          await lockOrganization(tx, org)
          await verifyOrigin(tx, event, permit)
          return receive(tx, org, event, String(permit.scopeRevision), originals.get(request))
        })
      } else {
        const accepted = await withAccess(request, 'write', 'active', async (tx, access) => {
          if (!mayWriteEvent(access.role, event) || event.authorId !== access.employee_id ||
              (event.deviceId ?? null) !== access.device_id) return denied()
          let revision = access.access_revision
          if (access.device_id) {
            const permit = deviceProof(event)
            if (permit.organizationId !== access.org_id) return badProof()
            await verifyOrigin(tx, event, permit)
            revision = String(permit.scopeRevision)
          } else if (event.offlineProof || event.deviceSignature) return badProof()
          return { org: access.org_id, result: await receive(tx, access.org_id, event, revision, originals.get(request)) }
        })
        org = accepted.org
        result = accepted.result
      }
      if (result.status !== 200) return reply.code(result.status).send(result.body)
      return process(org, event.authorId, event.eventId.toLowerCase())
    })
  })

  api.post<{ Body: Omit<InboundEvent['payload'], 'arrivedAt'> & { arrivedAt?: string } }>('/inventory/receipts', {
    config: writeLimit, bodyLimit: draftBodyLimit, schema: { body: webInboundSchema },
  }, async (request, reply) => {
    const key = request.headers['idempotency-key']
    if (typeof key !== 'string' || !new RegExp(uuidPattern).test(key)) {
      return fail(400, 'invalid_request', 'Требуется Idempotency-Key (UUID)')
    }
    const eventId = key.toLowerCase()
    const { access, accepted } = await withAccess(request, 'write', 'inventory', async (tx, access) => {
      if (access.role !== 'warehouse' || access.device_id) return denied()
      const old = (await tx.query<{ original: string }>(`
        SELECT original FROM server_events WHERE org_id=$1 AND author_id=$2 AND event_id=$3 AND device_id IS NULL`,
      [access.org_id, access.employee_id, eventId])).rows[0]
      const occurredAt = old ? (JSON.parse(old.original) as Event).occurredAt : (await tx.query<{ at: string }>(
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
      )).rows[0].at
      const event: InboundEvent = {
        envelopeVersion: 2, eventId, type: 'inventory_inbound', authorId: access.employee_id,
        occurredAt, physicalActionId: eventId, dependencies: [], files: [],
        payload: { ...request.body, arrivedAt: request.body.arrivedAt ?? occurredAt,
          arrivalAtCapture: request.body.arrivedAt === undefined, anchorUncertaintyMillis: 0 },
      }
      return { access, accepted: await receive(tx, access.org_id, event, access.access_revision) }
    })
    if (accepted.status === 409) return reply.code(409).send(accepted.body)
    const result = await process(access.org_id, access.employee_id, eventId)
    return reply.code(result.processingStatus === 'applied' ? 200 : 409).send(result)
  })

  const destination = { operationId: uuid, locationId: uuid, dispatchEventId: uuid }
  const measured = { ...destination, quantity: { ...string(36), pattern: '^([1-9][0-9]*(\\.[0-9]+)?|0\\.[0-9]*[1-9][0-9]*)$' },
    damagedQuantity: { ...string(36), pattern: '^(0|[1-9][0-9]*)(\\.[0-9]+)?$' }, deviceSignature: string(256, 1) }
  api.post<{ Params: { transferId: string }; Body: { operationId: string; locationId: string; dispatchEventId: string }
    & Partial<ReceiptAmounts> & { deviceSignature?: string } }>(
    '/inventory/warehouse-transfers/:transferId/receipts', {
      config: writeLimit, schema: {
        params: object({ transferId: uuid }), body: { oneOf: [object(destination),
          object({ ...measured, damageDescription: string(400, 1) }, Object.keys(measured))] },
      },
    }, async (request, reply) => {
      const key = request.headers['idempotency-key']
      if (typeof key !== 'string' || !new RegExp(uuidPattern).test(key)) {
        return fail(400, 'invalid_request', 'Требуется Idempotency-Key (UUID)')
      }
      const eventId = key.toLowerCase()
      const dependency = request.body.dispatchEventId.toLowerCase()
      if (eventId === dependency) return fail(400, 'invalid_request', 'Идентификаторы отправки и приёмки должны различаться')
      const { quantity, damagedQuantity, damageDescription, deviceSignature } = request.body
      if (damagedQuantity && (/^0(\.0+)?$/.test(damagedQuantity) ? damageDescription !== undefined : !damageDescription?.trim())) {
        return fail(400, 'invalid_request', 'Описание требуется только при повреждении')
      }
      const payload = {
        ...(quantity ? { quantity, damagedQuantity, ...(damageDescription ? { damageDescription } : {}) } : {}),
        transferId: request.params.transferId.toLowerCase(),
        operationId: request.body.operationId.toLowerCase(),
        locationId: request.body.locationId.toLowerCase(),
      }
      const { access, accepted } = await withAccess(request, 'write', 'active', async (tx, access) => {
        if (!access.device_id || !access.approval_epoch || !mayReceiveTransfer(access.role)) return denied()
        if (!await canReceiveAt(tx, access.org_id, access.employee_id, payload)) return notFound()
        const { rows: [old] } = await tx.query<{ kind: string; original: string }>(`
          SELECT kind,original FROM server_events WHERE (org_id,author_id,event_id,device_id)=($1,$2,$3,$4)`,
        [access.org_id, access.employee_id, eventId, access.device_id])
        if (old && old.kind !== 'warehouse_transfer_receipt') {
          return fail(409, 'idempotency_mismatch', 'Ключ уже использован другим действием')
        }
        const event: TransferReceiptEvent = {
          eventId, type: 'warehouse_transfer_receipt', authorId: access.employee_id,
          deviceId: access.device_id, approvalEpoch: old
            ? (JSON.parse(old.original) as TransferReceiptEvent).approvalEpoch : access.approval_epoch,
          occurredAt: old ? (JSON.parse(old.original) as TransferReceiptEvent).occurredAt : new Date().toISOString(),
          dependencies: [dependency], payload,
        }
        if (deviceSignature) {
          const { rows: [device] } = await tx.query('SELECT public_key FROM devices WHERE org_id=$1 AND id=$2',
            [access.org_id, access.device_id])
          const signature = Buffer.from(deviceSignature, 'base64')
          if (signature.toString('base64') !== deviceSignature ||
              !verify('sha256', receiptFields(event), { key: device.public_key, type: 'spki', format: 'der' }, signature)) badProof()
          // ECDSA can sign identical fields differently on a retry. Preserve the first proof.
          const prior: TransferReceiptEvent | undefined = old && JSON.parse(old.original)
          event.deviceSignature = prior?.deviceSignature && receiptFields(prior).equals(receiptFields(event))
            ? prior.deviceSignature : deviceSignature
        }
        return { access, accepted: await receive(tx, access.org_id, event, access.access_revision) }
      })
      if (accepted.status === 409) return reply.code(409).send(accepted.body)
      const result = await process(access.org_id, access.employee_id, eventId)
      if (result.processingStatus === 'applied') return reply.code(200).send(result)
      if (result.processingStatus === 'waiting_dependency') return reply.code(202).send(result)
      const message = result.reasonCode === 'transfer_already_received'
        ? 'Упаковка уже принята. Обновите список.' : 'Не удалось подтвердить приёмку. Обновите список.'
      return reply.code(409).send({ ...result, code: result.reasonCode, message })
    },
  )

  api.get('/sync/reconciliations', request => withAccess(request, 'read', 'active',
    (tx, actor) => reconciliationInbox(tx, actor, fail), { bindWebSession: !request.headers.authorization }))

  api.get<{ Params: { ackId: string } }>('/sync/investigations/:ackId', {
    schema: { params: object({ ackId: uuid }) },
  }, request => withAccess(request, 'read', 'chief', async (tx, access) => {
    if (access.device_id) return denied()
    return investigation(tx, access.org_id, request.params.ackId, fail)
  }, { bindWebSession: request.headers['x-csrf-token'] !== undefined }))

  api.get('/sync/transfer-receipts', request => withAccess(request, 'read', 'active', async (tx, access) => {
    if (!access.device_id || !mayReceiveTransfer(access.role)) return denied()
    // received is revision 1. Only a wait can precede a third revision for this event kind.
    const { rows } = await tx.query<Receipt>(`
      SELECT ${receiptColumns} FROM server_events e JOIN event_processing p USING (event_id)
      WHERE (e.org_id,e.author_id,e.device_id,e.scope_revision)=($1,$2,$3,$4)
        AND e.kind='warehouse_transfer_receipt' AND e.original::jsonb->>'approvalEpoch'=$5
        AND (p.status='waiting_dependency' OR p.revision>=3)
      ORDER BY e.received_at DESC,e.event_id`,
    [access.org_id, access.employee_id, access.device_id, access.access_revision, access.approval_epoch])
    return { scopeRevision: Number(access.access_revision), receipts: rows.map(cleanReceipt) }
  }))

  api.get<{ Params: { eventId: string }; Querystring: { original?: 'sha256' } }>('/sync/events/:eventId', {
    schema: { params: object({ eventId: uuid }), querystring: object({ original: { const: 'sha256' } }, []) },
  }, async request => {
    const original = request.query.original === 'sha256'
    const delivery = deliveryToken(request)
    if (delivery) {
      if (original) return denied()
      const permit = signedValue<Permit>('draft-permit', delivery) ?? badProof()
      const kinds: Event['type'][] = []
      if (permit.scopes.includes(scope)) kinds.push('draft_saved')
      if (permit.scopes.includes(inboundScope)) kinds.push('inventory_inbound')
      if (!kinds.length) return badProof()
      return transaction(db, async tx => {
        const current = await tx.query("SELECT 1 FROM devices WHERE org_id=$1 AND id=$2 AND status='approved'",
          [permit.organizationId, permit.deviceId])
        if (!current.rowCount) return notApproved()
        return receipt(tx, permit.organizationId, permit.authorId, request.params.eventId, { deviceId: permit.deviceId, kinds })
      }, 'read-only')
    }
    return withAccess(request, 'read', 'active', async (tx, access) => {
      if (access.role === 'supervisor' || access.role === 'chief' || access.role === 'operator') {
        const kinds: StoredEvent['type'][] = access.role === 'operator' ? ['material_consumed']
          : access.role === 'chief' ? ['reserve_reconciled', 'conflict_reviewed', 'accounting_adjusted', 'reserve_released'] : ['reserve_reconciled']
        const { rows: [record] } = await tx.query(`SELECT original::jsonb#>>'{payload,reservationId}' AS reservation
          FROM server_events WHERE (org_id,author_id,event_id)=($1,$2,$3) AND kind=ANY($5)
          AND device_id IS NOT DISTINCT FROM $4 AND original::jsonb ? 'envelopeVersion'`,
        [access.org_id, access.employee_id, request.params.eventId, access.device_id, kinds])
        if (record) {
          await reconciliationPosition(tx, access, record.reservation, fail)
          return receipt(tx, access.org_id, access.employee_id, request.params.eventId, { kinds, original })
        }
      }
      const kind = access.role === 'chief' ? 'draft_saved' : access.role === 'warehouse' ? 'inventory_inbound'
        : access.device_id && mayReceiveTransfer(access.role) ? 'warehouse_transfer_receipt' : undefined
      if (!kind || (original && kind === 'warehouse_transfer_receipt')) return denied()
      return receipt(tx, access.org_id, access.employee_id, request.params.eventId, {
        kinds: [kind], deviceId: original || kind === 'warehouse_transfer_receipt' ? device(access) : undefined, original,
      })
    })
  })

  api.post<{ Body: { bootMarker?: string } }>('/auth/offline-permit', {
    config: writeLimit, schema: { body: object({ bootMarker: bootMarkerSchema }, []) },
  }, async (request, reply) => {
    const outcome = await withAccess(request, 'write', 'active', async (tx, access) => {
      const deviceId = device(access)
      const bootMarker = request.body.bootMarker ?? ''
      return command(tx, request, access.org_id, `${access.employee_id}:${deviceId}`, 'offline_permit', [bootMarker], async () => {
        const now = Date.now()
        const permit: Permit = {
          permitId: randomUUID(), organizationId: access.org_id, authorId: access.employee_id, deviceId, environment, instanceId,
          approvalEpoch: Number(access.approval_epoch), scopeRevision: Number(access.access_revision),
          issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + day).toISOString(), bootMarker,
          scopes: ['profile.read', ...(access.role === 'chief' ? [scope] : access.role === 'warehouse' ? [inboundScope, capturedInboundScope]
            : access.role === 'supervisor' ? [reconcileScope] : access.role === 'operator' ? [consumptionScope] : [])],
        }
        return { status: 200, body: { ...permit, signedPermit: signValue('draft-permit', permit) } }
      })
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  api.get('/production-orders/drafts', request => withAccess(request, 'read', 'chief', async (tx, access) => {
    const { rows } = await tx.query(`
      SELECT d.id AS "draftId",d.revision,d.spec->>'title' AS title,d.updated_at AS "updatedAt",o.id AS "orderId"
      FROM production_order_drafts d LEFT JOIN production_orders o ON (o.org_id,o.draft_id)=(d.org_id,d.id)
      WHERE (d.org_id,d.owner_id)=($1,$2) ORDER BY d.updated_at DESC,d.id`, [access.org_id, access.employee_id])
    return rows
  }))

  api.get<{ Params: { draftId: string } }>(draftPath, { schema: { params: object({ draftId: uuid }) } }, request =>
    withAccess(request, request.headers.authorization ? 'write' : 'read', 'chief', async (tx, access) => {
      const draft = await readDraft(tx, access.org_id, access.employee_id, request.params.draftId) ?? notFound()
      if (draft.spec.orderPlan && request.headers['x-mf-draft-plan'] !== '3') return incompatible()
      if (access.device_id) await linkDevice(tx, access.org_id, access.employee_id, draft, access.device_id)
      return draft
    }))

  api.put<{ Params: { draftId: string }; Body: Edit }>(draftPath, {
    config: writeLimit, bodyLimit: draftBodyLimit, schema: { params: object({ draftId: uuid }), body: editSchema },
  }, async (request, reply) => {
    const draftId = request.params.draftId.toLowerCase()
    const key = request.headers['idempotency-key']
    if (typeof key !== 'string' || !new RegExp(uuidPattern).test(key)) {
      return fail(400, 'invalid_request', 'Требуется Idempotency-Key (UUID)')
    }
    const eventId = key.toLowerCase()
    const { access, accepted } = await withAccess(request, 'write', 'chief', async (tx, access) => {
      if (access.device_id) return denied()
      const old = (await tx.query<{ original: string }>(`
        SELECT original FROM server_events WHERE org_id=$1 AND author_id=$2 AND event_id=$3 AND device_id IS NULL`,
      [access.org_id, access.employee_id, eventId])).rows[0]
      const event: DraftEvent = {
        envelopeVersion: request.body.spec.orderPlan ? orderDraftEnvelope : 1, eventId, type: 'draft_saved', authorId: access.employee_id,
        occurredAt: old ? (JSON.parse(old.original) as Event).occurredAt : new Date().toISOString(),
        dependencies: [], files: [], payload: { draftId, ...request.body },
      }
      return { access, accepted: await receive(tx, access.org_id, event, access.access_revision) }
    })
    if (accepted.status === 409) return reply.code(409).send(accepted.body)
    const result = await process(access.org_id, access.employee_id, eventId)
    if (result.reasonCode === 'not_found') return notFound()
    if (result.processingStatus !== 'applied') {
      return fail(409, result.reasonCode ?? 'version_stale', 'Оригинал сохранён для разбора', { conflictId: result.conflictId })
    }
    const applied = await transaction(db, async tx => (await tx.query<{ data: Draft }>(`
      SELECT c.data FROM server_changes c WHERE c.org_id=$1 AND c.owner_id=$2 AND c.draft_id=$3 AND c.draft_revision=$4`,
    [access.org_id, access.employee_id, draftId, request.body.baseRevision + 1])).rows[0]?.data)
    return applied ?? notFound()
  })

  function cursorScope(access: AuthorizedActor) {
    return [hooks.syncEpoch, access.org_id, access.employee_id, device(access), access.access_revision, access.approval_epoch].join(':')
  }

  function sequence(access: AuthorizedActor, stream: Stream, cursor?: string) {
    if (!cursor) return '0'
    const claims = signedValue<[string, Stream, string]>('sync-cursor', cursor)
    return claims && claims[0] === cursorScope(access) && claims[1] === stream ? claims[2] : snapshotRequired()
  }

  async function packageFor(tx: PoolClient, access: AuthorizedActor, stream: Stream, cursor?: string, snapshot = false, asOf = new Date().toISOString()) {
    const start = sequence(access, stream, cursor)
    let end = start
    let hasMore = false
    const changes: Change[] = []
    const deviceId = device(access)
    if (stream === 'critical') {
      const inventory = canReadInventory(access) ? await inventorySnapshot(tx, access) : undefined
      const assignmentIds = (await personalAssignments(tx, [access])).get(access.id)
      if (!cursor || snapshot || inventory || assignmentIds) changes.push({
        kind: 'permission', action: 'upsert', id: access.employee_id,
        data: { assignmentIds, inventory, profile: await profile(tx, access), scopeRevision: Number(access.access_revision),
          approvalEpoch: Number(access.approval_epoch), canWriteDrafts: access.role === 'chief',
          canRecordInbound: access.role === 'warehouse' },
      })
      end = '1'
    } else if (access.role === 'chief') {
      const args = [access.org_id, access.employee_id, deviceId]
      const high = (await tx.query<{ sequence: string }>(`
        SELECT COALESCE(MAX(sequence),0) AS sequence FROM server_changes WHERE org_id=$1 AND owner_id=$2`, args.slice(0, 2)
      )).rows[0].sequence
      if (BigInt(start) > BigInt(high)) return snapshotRequired()
      const { rows } = snapshot ? await tx.query<{ id: string; data: Draft; sequence: string }>(`
        SELECT c.draft_id AS id,c.data,c.sequence FROM server_changes c
        JOIN production_order_drafts d ON (d.org_id,d.owner_id,d.id,d.revision)=(c.org_id,c.owner_id,c.draft_id,c.draft_revision)
        JOIN draft_devices v ON (v.org_id,v.owner_id,v.draft_id)=(c.org_id,c.owner_id,c.draft_id)
        WHERE c.org_id=$1 AND c.owner_id=$2 AND v.device_id=$3 ORDER BY c.sequence`, args)
        : await tx.query<{ id: string; data: Draft; sequence: string }>(`
        SELECT c.draft_id AS id,c.data,c.sequence FROM server_changes c
        JOIN draft_devices v ON (v.org_id,v.owner_id,v.draft_id)=(c.org_id,c.owner_id,c.draft_id)
        WHERE c.org_id=$1 AND c.owner_id=$2 AND v.device_id=$3 AND c.sequence>$4 AND c.draft_revision>=v.first_revision
        ORDER BY c.sequence LIMIT 51`, [...args, start])
      hasMore = !snapshot && rows.length > 50
      const visible = hasMore ? rows.slice(0, 50) : rows
      end = hasMore ? visible[visible.length - 1].sequence : high
      changes.push(...visible.map(row => ({ kind: 'draft' as const, action: 'upsert' as const, id: row.id, data: row.data })))
    }
    return { stream, cursor: signValue('sync-cursor', [cursorScope(access), stream, end]), hasMore, asOf, changes }
  }

  function requireCompatiblePlan(request: FastifyRequest, pkg: Awaited<ReturnType<typeof packageFor>>) {
    if (request.headers['x-mf-draft-plan'] !== '3' &&
        pkg.changes.some(change => change.kind === 'draft' && (change.data as Draft).spec.orderPlan)) return incompatible()
    return pkg
  }

  for (const stream of ['critical', 'regular'] as const) {
    api.get<{ Querystring: { cursor?: string } }>('/sync/' + stream, {
      schema: { querystring: object({ cursor: cursorSchema }, []) },
    }, request => withAccess(request, 'read', 'active', async (tx, access) => requireCompatiblePlan(request, await packageFor(tx, access, stream, request.query.cursor))))
  }

  api.get('/sync/snapshot', request => withAccess(request, 'read', 'active', async (tx, access) => {
    const asOf = new Date().toISOString()
    return {
      critical: await packageFor(tx, access, 'critical', undefined, true, asOf),
      regular: requireCompatiblePlan(request, await packageFor(tx, access, 'regular', undefined, true, asOf)),
    }
  }))

  api.post<{ Body: { stream: Stream; cursor: string } }>('/sync/ack', {
    schema: { body: object({ stream: { enum: ['critical', 'regular'] }, cursor: cursorSchema }) },
  }, async (request, reply) => {
    const { stream, cursor } = request.body
    await withAccess(request, 'write', 'active', async (tx, access) => {
      await tx.query(`
        INSERT INTO device_sync_state (org_id,owner_id,device_id,scope,stream,sequence)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (org_id,owner_id,device_id,scope,stream)
        DO UPDATE SET sequence=GREATEST(device_sync_state.sequence,EXCLUDED.sequence)`,
      [access.org_id, access.employee_id, device(access), cursorScope(access), stream, sequence(access, stream, cursor)])
    })
    return reply.code(204).send()
  })

  api.get<{ Querystring: { clientVersion?: string } }>('/sync/compatibility', {
    schema: { querystring: object({ clientVersion: string(40, 1) }, []) },
  }, request => withAccess(request, 'read', 'active', async () => {
    if (request.query.clientVersion && !['c1.2', 'c1.3', 'c2.1.5'].includes(request.query.clientVersion)) return incompatible()
    return { envelopeVersions: request.query.clientVersion === 'c2.1.5' ? [1, 2, orderDraftEnvelope] : [1, 2], environment }
  }))

  // The permit binds the clock and device. Only the live session and assignment grant ACK access.
  async function verifyAck(tx: PoolClient, actor: AuthorizedActor, event: VersionAck) {
    const proof = event.offlineProof
    const permit = signedValue<Permit>('draft-permit', proof.signedPermit) ?? badProof()
    const time = Date.parse(permit.issuedAt) + proof.elapsedMillis
    const now = Date.now()
    if (permit.environment !== environment || permit.instanceId !== instanceId || permit.organizationId !== actor.org_id ||
        permit.authorId !== actor.employee_id || permit.deviceId !== actor.device_id ||
        permit.scopeRevision !== Number(actor.access_revision) || permit.approvalEpoch !== Number(actor.approval_epoch) ||
        proof.anchorId !== permit.permitId || proof.bootMarker !== permit.bootMarker || proof.elapsedMillis >= day ||
        Date.parse(event.occurredAt) !== time || time > now || now >= Date.parse(permit.expiresAt)) return badProof()
    await verifyOrigin(tx, event, permit)
  }
}
