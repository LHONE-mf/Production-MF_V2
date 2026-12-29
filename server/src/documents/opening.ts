import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { singleWarehouse, placePackage } from './placement.js'

type Act = { actNumber: string; rows: {
  rowNumber: number; itemId: string; unit: string; locationId: string; manufacturer: string; lotNumber: string
  manufacturedOn: string; originalExpiresAt: string; quality: 'blocked' | 'unverified'
  packaging: { code: string; kind: string; quantity: string }[]
}[] }

const object = (properties: object) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) })
const uuid = { type: 'string', pattern: uuidPattern }
const label = (maxLength: number) => ({ type: 'string', maxLength, pattern: '^(?!\\s)(?!.*\\s$)[^\\u0000-\\u001f\\u007f\\uD800-\\uDFFF]+$' })
const date = { type: 'string', format: 'date' }
const actSchema = object({
  actNumber: label(120),
  rows: { type: 'array', minItems: 1, maxItems: 100, items: object({
    rowNumber: { type: 'integer', minimum: 1, maximum: 2147483647 },
    itemId: uuid, unit: label(32), locationId: uuid, manufacturer: label(160), lotNumber: label(120),
    manufacturedOn: date, originalExpiresAt: { type: 'string', format: 'date-time' }, quality: { enum: ['blocked', 'unverified'] },
    packaging: { type: 'array', minItems: 1, maxItems: 40, items: object({
      code: label(120), kind: label(80),
      quantity: { type: 'string', maxLength: 36, pattern: '^([1-9][0-9]*(\\.[0-9]+)?|0\\.[0-9]*[1-9][0-9]*)$' },
    }) },
  }) },
})

const identity = (value: string) => value.trim().normalize().toLowerCase()
const lotKey = (item: string, manufacturer: string, number: string) =>
  canonicalJson([item, manufacturer, number].map(identity))

// A delayed receipt or a relabelled opening lot cannot establish new stock.
export async function overlapsOpening(tx: PoolClient, org: string, earliest: Date | string | undefined,
  item: string, manufacturer: string, number: string, packs: { code: string }[]) {
  const { rows: [opening] } = await tx.query<{ later: boolean; act: Act }>(`
    SELECT $2::timestamptz > c.received_at AS later, s.original::jsonb->'payload' AS act
    FROM server_events c JOIN server_events s ON s.org_id=c.org_id AND s.kind='opening_staged'
    WHERE c.org_id=$1 AND c.kind='opening_inventory'`, [org, earliest])
  if (!opening) return false
  if (!opening.later) return true
  const lot = lotKey(item, manufacturer, number)
  const codes = new Set(packs.map(p => identity(p.code)))
  return opening.act.rows.some(row => lotKey(row.itemId, row.manufacturer, row.lotNumber) === lot ||
    row.packaging.some(pack => codes.has(identity(pack.code))))
}

async function record(tx: PoolClient, actor: AuthorizedActor, kind: 'opening_staged' | 'opening_inventory' | 'opening_quality_decided', payload: object) {
  const eventId = randomUUID()
  const original = canonicalJson({ type: kind, eventId, authorId: actor.employee_id, payload })
  const hash = hashSecret(original)
  await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,kind,original,original_hash,scope_revision)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [actor.org_id, eventId, actor.employee_id, kind, original, hash, actor.access_revision])
  await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
  await audit(tx, actor.org_id, kind, { actor: actor.employee_id, detail: { eventId } })
  return { eventId, hash }
}

async function current(tx: PoolClient, org: string) {
  return (await tx.query<{ stageId: string; authorId: string; act: Act; confirmationId: string | null }>(`
    SELECT s.event_id AS "stageId",s.author_id AS "authorId",s.original::jsonb->'payload' AS act,
      c.event_id AS "confirmationId"
    FROM server_events s LEFT JOIN server_events c ON c.org_id=s.org_id AND c.kind='opening_inventory'
    WHERE s.org_id=$1 AND s.kind='opening_staged'`, [org])).rows[0]
}

export function registerOpening(api: FastifyInstance, { withAccess, command, fail }: RouteAccess) {
  // withAccess holds the same organization lock as inbound acceptance and processing.
  async function check(tx: PoolClient, org: string, author: string, act: Act) {
    const started = await tx.query(`SELECT 1 FROM server_events WHERE org_id=$1 AND kind NOT IN ('draft_saved','opening_staged')
      UNION ALL SELECT 1 FROM lots WHERE org_id=$1 UNION ALL SELECT 1 FROM production_orders WHERE org_id=$1 LIMIT 1`, [org])
    if (started.rowCount) fail(409, 'opening_closed', 'Уже есть учётные факты')
    const warehouse = await singleWarehouse(tx, org)
    const rows = new Set<number>()
    const lots = new Set<string>()
    const codes = new Set<string>()
    const today = new Date().toISOString().slice(0, 10)
    for (const row of act.rows) {
      const lot = lotKey(row.itemId, row.manufacturer, row.lotNumber)
      if (rows.has(row.rowNumber) || lots.has(lot)) fail(409, 'opening_duplicate', 'Повтор строки или партии')
      rows.add(row.rowNumber)
      lots.add(lot)
      for (const pack of row.packaging) {
        const code = identity(pack.code)
        if (codes.has(code)) fail(409, 'opening_duplicate', 'Повтор упаковки')
        codes.add(code)
      }
      if (row.manufacturedOn.startsWith('0000') || row.manufacturedOn > today ||
          !(Date.parse(row.originalExpiresAt) > Date.parse(row.manufacturedOn))) {
        fail(400, 'invalid_request', 'Проверьте даты партии')
      }
      const valid = await tx.query(`SELECT 1 FROM locations l
        JOIN employee_workshops w USING (org_id,workshop_id)
        JOIN items i ON i.org_id=l.org_id
        WHERE l.org_id=$1 AND l.workshop_id=$2 AND l.id=$3 AND w.employee_id=$4
          AND i.id=$5 AND i.unit=$6 AND i.kind IN ('raw','material')`,
      [org, warehouse, row.locationId, author, row.itemId, row.unit])
      if (!valid.rowCount) fail(403, 'permission_denied', 'Недоступное место или материал')
    }
  }

  api.get('/inventory/opening/receipt', request => withAccess(request, 'read', 'inventory', async (tx, actor) => {
    if (actor.role !== 'warehouse') fail(403, 'permission_denied', 'Только кладовщик')
    const stage = await current(tx, actor.org_id)
    if (!stage) return fail(404, 'not_found', 'Акт не найден')
    if (stage.authorId !== actor.employee_id) fail(403, 'permission_denied', 'Квитанция доступна только автору')
    return { stageId: stage.stageId, confirmationId: stage.confirmationId }
  }, { bindWebSession: true }))

  api.get('/inventory/opening', request => withAccess(request, 'read', 'chief', async (tx, actor) =>
    await current(tx, actor.org_id) ?? fail(404, 'not_found', 'Акт не найден'), { bindWebSession: true }))

  api.post<{ Body: Act }>('/inventory/opening', { schema: { body: actSchema } }, async (request, reply) => {
    const result = await withAccess(request, 'write', 'inventory', async (tx, actor) => {
      if (actor.role !== 'warehouse' || actor.device_id) fail(403, 'permission_denied', 'Только кладовщик через веб')
      const org = actor.org_id
      const act = request.body
      return command(tx, request, org, actor.employee_id, 'opening_staged', [canonicalJson(act)], async () => {
        if (await current(tx, org)) fail(409, 'opening_closed', 'Акт уже внесён')
        await check(tx, org, actor.employee_id, act)
        const { eventId } = await record(tx, actor, 'opening_staged', act)
        await tx.query(`INSERT INTO opening_rows (org_id,act_number,row_number,stage_id)
          SELECT $1,$2,unnest($3::int[]),$4`, [org, act.actNumber, act.rows.map(r => r.rowNumber), eventId])
        return { status: 201, body: { stageId: eventId } }
      })
    })
    return reply.code(result.status).send(result.body)
  })

  api.post<{ Body: { stageId: string } }>('/inventory/opening/confirm', {
    schema: { body: object({ stageId: uuid }) },
  }, async (request, reply) => {
    const result = await withAccess(request, 'write', 'chief', async (tx, actor) => {
      const org = actor.org_id
      const stageId = request.body.stageId.toLowerCase()
      return command(tx, request, org, actor.employee_id, 'opening_inventory', [stageId], async () => {
        const stage = await current(tx, org)
        if (!stage || stage.stageId !== stageId || stage.confirmationId) return fail(409, 'version_stale', 'Нет такого акта к подтверждению')
        const author = await tx.query(`SELECT 1 FROM employees e JOIN server_events s ON
          (s.org_id,s.author_id,s.scope_revision)=(e.org_id,e.id,e.access_revision)
          WHERE s.org_id=$1 AND s.event_id=$2 AND e.role='warehouse' AND e.blocked_at IS NULL AND e.id<>$3
            AND s.original_hash=sha256(convert_to(s.original,'UTF8'))`,
        [org, stageId, actor.employee_id])
        if (!author.rowCount) fail(409, 'version_stale', 'Права автора изменились')
        await check(tx, org, stage.authorId, stage.act)
        const { eventId, hash } = await record(tx, actor, 'opening_inventory', { stageId })
        await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$2,$3)', [org, eventId, hash])
        for (const row of stage.act.rows) {
          const { rows: [lot] } = await tx.query(`INSERT INTO lots
            (org_id,id,item_id,manufacturer,number,manufactured_on,original_expires_at,input_check_required,created_event_id)
            SELECT org_id,lot_id,$4,$5,$6,$7,$8,true,$9 FROM opening_rows
            WHERE org_id=$1 AND stage_id=$2 AND row_number=$3 RETURNING id`,
          [org, stageId, row.rowNumber, row.itemId, row.manufacturer, row.lotNumber, row.manufacturedOn, row.originalExpiresAt, eventId])
          for (const pack of row.packaging) {
            const position = randomUUID()
            await placePackage(tx, org, lot.id, row.locationId, position, { ...pack, handlingUnitId: randomUUID() })
            await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity)
              VALUES ($1,$2,$3,$4,'opening_inventory',$5)`, [org, randomUUID(), position, eventId, pack.quantity])
            await tx.query('INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,$3)',
              [org, position, 'opening_' + row.quality])
          }
        }
        return { status: 201, body: { confirmationId: eventId } }
      })
    }, { bindWebSession: true })
    return reply.code(result.status).send(result.body)
  })
}

type Protocol = {
  stageId: string; actNumber: string; rowNumber: number; lotId: string
  number: string; inspectedOn: string; validity: 'valid'; conclusion: 'positive'
}

export function registerOpeningQuality(api: FastifyInstance, { withAccess, command, fail }: RouteAccess,
  scopedLot: (tx: PoolClient, actor: AuthorizedActor, lotId: string) => Promise<unknown>) {
  async function reference(tx: PoolClient, actor: AuthorizedActor, lotId: string) {
    if (actor.role !== 'qa') fail(403, 'permission_denied', 'Только сотрудник ОТК')
    await scopedLot(tx, actor, lotId)
    const { rows } = await tx.query(`
      SELECT r.stage_id AS "stageId",r.act_number AS "actNumber",r.row_number AS "rowNumber",r.lot_id AS "lotId"
      FROM opening_rows r JOIN lots l ON (l.org_id,l.id)=(r.org_id,r.lot_id)
      JOIN server_events c ON (c.org_id,c.event_id)=(l.org_id,l.created_event_id)
      JOIN server_events s ON (s.org_id,s.event_id)=(r.org_id,r.stage_id)
      JOIN event_processing cp ON cp.event_id=c.event_id AND cp.status='applied'
      JOIN event_processing sp ON sp.event_id=s.event_id AND sp.status='applied'
      WHERE r.org_id=$1 AND r.lot_id=$2 AND c.kind='opening_inventory' AND s.kind='opening_staged'
        AND c.original::jsonb->'payload'->>'stageId'=r.stage_id::text
        AND c.original_hash=sha256(convert_to(c.original,'UTF8'))
        AND s.original_hash=sha256(convert_to(s.original,'UTF8'))
        AND s.original::jsonb->'payload' @> jsonb_build_object('actNumber',r.act_number,
          'rows',jsonb_build_array(jsonb_build_object('rowNumber',r.row_number,'quality','unverified',
            'lotNumber',l.number,'manufacturer',l.manufacturer)))`, [actor.org_id, lotId])
    return rows[0] ?? fail(404, 'not_found', 'Строка не найдена')
  }

  const path = '/inventory/opening/quality'
  api.get<{ Params: { lotId: string } }>(path + '/:lotId', { schema: { params: object({ lotId: uuid }) } },
    request => withAccess(request, 'read', 'inventory', (tx, actor) =>
      reference(tx, actor, request.params.lotId), { bindWebSession: true }))

  api.post<{ Body: Protocol }>(path, { schema: { body: object({
    stageId: uuid, actNumber: label(120), rowNumber: { type: 'integer', minimum: 1, maximum: 2147483647 },
    lotId: uuid, number: label(120), inspectedOn: date, validity: { const: 'valid' }, conclusion: { const: 'positive' },
  }) } }, async (request, reply) => {
    const result = await withAccess(request, 'write', 'inventory', async (tx, actor) => {
      const body = request.body
      const org = actor.org_id
      const row = await reference(tx, actor, body.lotId)
      return command(tx, request, org, actor.employee_id, 'opening_quality_decided', [canonicalJson(body)], async () => {
        if (row.stageId !== body.stageId || row.rowNumber !== body.rowNumber || row.actNumber !== body.actNumber ||
            row.lotId !== body.lotId) fail(409, 'version_stale', 'Проверьте строку акта')
        if (body.inspectedOn.startsWith('0000')) fail(400, 'invalid_request', 'Проверьте дату протокола')
        const { rows: [proof] } = await tx.query(`
          SELECT array_agg(h.id ORDER BY h.id) AS ids
          FROM lots l JOIN stock_positions p ON (p.org_id,p.lot_id)=(l.org_id,l.id)
          LEFT JOIN quality_holds h ON (h.org_id,h.position_id)=(p.org_id,p.id)
            AND h.reason='opening_unverified' AND h.incoming_case_id IS NULL
          WHERE l.org_id=$1 AND l.id=$2 AND l.original_expires_at>clock_timestamp()
            AND $3::date BETWEEN l.manufactured_on AND (statement_timestamp() AT TIME ZONE 'UTC')::date
            AND NOT EXISTS (SELECT FROM quality_reports WHERE org_id=$1 AND number=$4)
            AND NOT EXISTS (SELECT FROM server_events WHERE org_id=$1 AND kind='opening_quality_decided'
              AND original::jsonb->'payload'->>'number'=$4)
          HAVING count(*)>0 AND bool_and(h.id IS NOT NULL AND
            (SELECT array_agg(reason) FROM active_quality_holds a
             WHERE (a.org_id,a.position_id)=(p.org_id,p.id)) IS NOT DISTINCT FROM ARRAY['opening_unverified']
            AND EXISTS (SELECT FROM stock_movements m WHERE (m.org_id,m.position_id)=(p.org_id,p.id)
              AND m.kind='opening_inventory' AND m.action_id=l.created_event_id AND m.quantity=p.physical_quantity))`,
        [org, body.lotId, body.inspectedOn, body.number])
        if (!proof) return fail(409, 'version_stale', 'Проверьте протокол, годность и ограничения партии')
        const { eventId } = await record(tx, actor, 'opening_quality_decided', { ...body, holdIds: proof.ids })
        return { status: 201, body: { decisionId: eventId } }
      })
    }, { bindWebSession: true })
    return reply.code(result.status).send(result.body)
  })
}

// Authenticate the immutable originals once per selection, not once per package.
export const openingEvidence = `opening_events AS (
    SELECT e.event_id,e.author_id,e.kind,e.original_hash,e.original::jsonb->'payload' AS body
    FROM server_events e JOIN event_processing ep USING(event_id)
    WHERE e.org_id=$1 AND e.kind IN ('opening_staged','opening_inventory','opening_quality_decided')
      AND ep.status='applied' AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
      AND e.original::jsonb @> jsonb_build_object('type',e.kind,'eventId',e.event_id,'authorId',e.author_id)
  )`

// Correlated with the canonical stock projection. Absence of a hold alone is not proof.
export const verifiedOpeningPackage = `EXISTS (
  SELECT FROM opening_rows r
  JOIN opening_events s ON s.event_id=r.stage_id AND s.kind='opening_staged'
  JOIN opening_events c ON c.event_id=lot.created_event_id AND c.kind='opening_inventory'
    AND c.body->>'stageId'=r.stage_id::text AND c.author_id<>s.author_id
  JOIN physical_actions a ON (a.org_id,a.action_id,a.event_id,a.input_hash)=(r.org_id,c.event_id,c.event_id,c.original_hash)
  JOIN stock_movements m ON (m.org_id,m.action_id,m.position_id)=(a.org_id,a.action_id,p.id)
    AND m.kind='opening_inventory' AND m.quantity=p.physical_quantity
  JOIN quality_holds h ON (h.org_id,h.position_id)=(p.org_id,p.id)
    AND h.reason='opening_unverified' AND h.incoming_case_id IS NULL
  JOIN opening_events d ON d.kind='opening_quality_decided' AND d.body @> jsonb_build_object(
    'stageId',r.stage_id,'actNumber',r.act_number,'rowNumber',r.row_number,'lotId',r.lot_id,
    'validity','valid','conclusion','positive','holdIds',jsonb_build_array(h.id))
  CROSS JOIN LATERAL jsonb_array_elements(s.body->'rows') line
  CROSS JOIN LATERAL jsonb_array_elements(line->'packaging') pack
  WHERE (r.org_id,r.lot_id)=(lot.org_id,lot.id)
    AND EXISTS (SELECT FROM employee_workshops WHERE (org_id,employee_id,workshop_id)=($1,$4,l.workshop_id))
    AND s.body->>'actNumber'=r.act_number
    AND line @> jsonb_build_object('rowNumber',r.row_number,'quality','unverified','lotNumber',lot.number,
      'manufacturer',lot.manufacturer,'manufacturedOn',lot.manufactured_on,'unit',i.unit)
    AND (line->>'itemId')::uuid=i.id AND (line->>'locationId')::uuid=l.id
    AND (line->>'originalExpiresAt')::timestamptz=lot.original_expires_at
    AND pack->>'code'=hu.code AND pack->>'kind'=hu.kind AND (pack->>'quantity')::numeric=m.quantity
    AND btrim(d.body->>'number')<>'' AND (d.body->>'inspectedOn')::date
      BETWEEN lot.manufactured_on AND (statement_timestamp() AT TIME ZONE 'UTC')::date
    AND NOT EXISTS (SELECT FROM stock_movements other WHERE (other.org_id,other.position_id)=(p.org_id,p.id)
      AND other.id<>m.id)
)`
