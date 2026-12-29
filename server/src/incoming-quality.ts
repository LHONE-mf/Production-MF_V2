import { registerOpeningQuality } from './documents/opening.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import type { AuthorizedActor, RouteAccess } from './identity/route-access.js'
import { audit, uuidPattern } from './db.js'
import { registerIncomingFiles } from './incoming-files.js'

const uuid = { type: 'string', pattern: uuidPattern }
const dateTime = { type: 'string', format: 'date-time' }
const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000]+$' })
const object = (properties: object, required = Object.keys(properties)) =>
  ({ type: 'object', additionalProperties: false, properties, required })
const criteria = { type: 'array', maxItems: 40, items: object({
  field: text(120), unit: text(40), criterion: text(400), method: text(400),
}) }
const observation = object({ field: text(120), value: text(400), observedAt: dateTime }, ['field', 'observedAt'])
const result = object({ field: text(120), result: { enum: ['conforms', 'does_not_conform', 'not_evaluated'] }, note: text(400) }, ['field', 'result'])
type Criterion = { field: string; unit: string; criterion: string; method: string }
type Requirements = { versionId: string; revision: number; required: boolean; criteria: Criterion[]; program: string }
type VersionCommand = { baseRevision: number; required: boolean; criteria: Criterion[]; program?: string; reason: string }
type Decision = { conclusion: 'positive' | 'negative'; reason: string }
type Report = {
  number: string; inspectedOn: string; expectedAttempt: number; repeatProgram?: string;
  observations: { field: string; value?: string; observedAt: string }[];
  results: { field: string; result: string; note?: string }[];
  conclusion: Decision['conclusion'] | 'pending_decision'; reason: string; fileIds?: string[];
}

const versionColumns = `id AS "versionId", item_id AS "itemId", revision, to_char(effective_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "effectiveAt",
  author_id AS "authorId", required, criteria, program, reason`

async function versionAt(tx: PoolClient, org: string, item: string, time: Date | string) {
  return (await tx.query<Requirements>(`SELECT ${versionColumns} FROM incoming_quality_versions
    WHERE org_id=$1 AND item_id=$2 AND effective_at <= $3 ORDER BY revision DESC LIMIT 1`, [org, item, time])).rows[0]
}

export async function recordIncomingCase(tx: PoolClient, input: {
  org: string; itemId: string; lotId: string; author: string; actionId: string; arrivedAt?: Date | string; latestArrival?: Date | string;
}) {
  const { org, itemId, lotId, author, actionId, arrivedAt, latestArrival } = input
  const version = arrivedAt && await versionAt(tx, org, itemId, arrivedAt)
  const last = latestArrival ? await versionAt(tx, org, itemId, latestArrival) : version
  const certain = arrivedAt && (version || undefined)?.versionId === (last || undefined)?.versionId
  const kind = !certain ? 'review' : version && version.required ? 'required' : 'none'
  await tx.query(`INSERT INTO incoming_quality_cases (org_id,id,lot_id,item_id,action_id,author_id,kind,version_id,reason)
    VALUES ($1,$2,$3,$4,$2,$5,$6,$7,$8)`, [
    org, actionId, lotId, itemId, author, kind, certain && version ? version.versionId : null,
    !arrivedAt ? 'unverified_arrival_time' : !certain ? 'requirements_boundary' : kind,
  ])
  if (kind !== 'none') {
    await tx.query(`INSERT INTO quality_holds (org_id,position_id,incoming_case_id,reason)
      SELECT org_id,position_id,action_id,'incoming_quality' FROM stock_movements WHERE org_id=$1 AND action_id=$2`, [org, actionId])
  }
  await tx.query(`INSERT INTO quality_holds (org_id,position_id,incoming_case_id,reason)
    SELECT DISTINCT m.org_id,m.position_id,c.id,'incoming_quality'
    FROM stock_movements m JOIN incoming_quality_cases c ON c.org_id=m.org_id AND c.lot_id=$3 AND c.id<>$2
    JOIN active_quality_holds h ON (h.org_id,h.incoming_case_id)=(c.org_id,c.id)
    WHERE m.org_id=$1 AND m.action_id=$2 AND (h.reason='incoming_negative' OR c.kind='assigned')
    ON CONFLICT DO NOTHING`, [org, actionId, lotId])
}

const accessToLocation = `($2::boolean OR EXISTS (
  SELECT 1 FROM employee_workshops ew WHERE ew.org_id=l.org_id AND ew.workshop_id=l.workshop_id AND ew.employee_id=$3
))`
const scope = (access: AuthorizedActor) => [access.org_id, access.role === 'chief', access.employee_id] as const
const casePositions = `(
  SELECT h.position_id FROM quality_holds h WHERE (h.org_id,h.incoming_case_id)=(c.org_id,c.id)
  UNION
  SELECT m.position_id FROM stock_movements m WHERE (m.org_id,m.action_id)=(c.org_id,c.action_id)
)`
const caseScope = `c.org_id=$1 AND EXISTS (SELECT 1 FROM ${casePositions} p)
  AND NOT EXISTS (
    SELECT 1 FROM ${casePositions} related JOIN stock_positions p ON p.org_id=c.org_id AND p.id=related.position_id
    JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id) WHERE NOT ${accessToLocation}
  )`
const caseQuery = `
  SELECT c.id AS "caseId", c.lot_id AS "lotId", c.item_id AS "itemId", c.action_id AS "actionId",
    c.kind, c.reason AS "sourceReason", c.created_at AS "createdAt", c.author_id AS "authorId",
    lot.number AS "lotNumber", i.sku, i.name,
    ver.id AS "versionId", ver.revision, ver.required, ver.criteria, ver.program,
    v.reason AS "reviewReason", v.author_id AS "reviewAuthorId", v.resolved_arrived_at AS "resolvedArrivedAt",
    v.created_at AS "reviewedAt",
    e.received_at AS "receivedAt", e.original::jsonb #>> '{payload,arrivedAt}' AS "reportedArrivedAt",
    COALESCE(last.attempt,0) AS attempt, last.conclusion,
    CASE WHEN last.conclusion='negative' THEN 'negative' WHEN last.conclusion='positive' THEN 'positive'
      WHEN last.attempt IS NOT NULL THEN 'awaiting_decision'
      WHEN c.kind IN ('review','legacy') AND v.case_id IS NULL THEN 'review'
      WHEN ver.required IS TRUE THEN 'pending' ELSE 'not_required' END AS state
  FROM incoming_quality_cases c
  JOIN lots lot ON (lot.org_id,lot.id)=(c.org_id,c.lot_id)
  JOIN items i ON (i.org_id,i.id)=(c.org_id,c.item_id)
  LEFT JOIN incoming_quality_reviews v ON (v.org_id,v.case_id)=(c.org_id,c.id)
  LEFT JOIN incoming_quality_versions ver ON (ver.org_id,ver.id)=(c.org_id,COALESCE(v.version_id,c.version_id))
  LEFT JOIN physical_actions a ON (a.org_id,a.action_id)=(c.org_id,c.action_id)
  LEFT JOIN server_events e ON (e.org_id,e.event_id)=(a.org_id,a.event_id)
  LEFT JOIN LATERAL (
    SELECT r.attempt,d.conclusion FROM quality_reports r LEFT JOIN quality_decisions d ON (d.org_id,d.report_id)=(r.org_id,r.id)
    WHERE (r.org_id,r.case_id)=(c.org_id,c.id) ORDER BY r.attempt DESC LIMIT 1
  ) last ON true`
type QualityCase = Requirements & {
  caseId: string; lotId: string; itemId: string; kind: string; state: string; attempt: number; receivedAt: Date | null;
}

export function registerIncomingQuality(api: FastifyInstance, { withAccess, command, fail }: Pick<RouteAccess, 'withAccess' | 'command' | 'fail'>) {
  const denied = () => fail(403, 'permission_denied', 'Недостаточно полномочий')
  const missing = () => fail(404, 'not_found', 'Запись не найдена')
  const stale = () => fail(409, 'version_stale', 'Запись изменилась. Обновите данные.')
  const invalid = (message: string) => fail(400, 'invalid_request', message)
  function qa(access: AuthorizedActor) {
    if (access.role !== 'qa') denied()
  }
  function qualityReader(access: AuthorizedActor) {
    if (access.role !== 'qa' && access.role !== 'chief') denied()
  }
  async function findCase(tx: PoolClient, access: AuthorizedActor, id: string) {
    const { rows } = await tx.query<QualityCase>(`${caseQuery} WHERE ${caseScope} AND c.id=$4`, [...scope(access), id])
    return rows[0] ?? missing()
  }
  async function scopedLot(tx: PoolClient, access: AuthorizedActor, lotId: string) {
    const result = await tx.query<{ item_id: string }>(`
      SELECT lot.item_id FROM lots lot WHERE lot.org_id=$1 AND lot.id=$4
        AND EXISTS (SELECT 1 FROM stock_positions p WHERE (p.org_id,p.lot_id)=(lot.org_id,lot.id))
        AND NOT EXISTS (SELECT 1 FROM stock_positions p JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id)
          WHERE (p.org_id,p.lot_id)=(lot.org_id,lot.id) AND NOT ${accessToLocation})`, [...scope(access), lotId])
    return result.rows[0] ?? missing()
  }

  async function holdLot(tx: PoolClient, access: AuthorizedActor, entry: QualityCase) {
    await scopedLot(tx, access, entry.lotId)
    await tx.query(`INSERT INTO quality_holds (org_id,position_id,incoming_case_id,reason)
      SELECT org_id,id,$3,'incoming_quality' FROM stock_positions WHERE org_id=$1 AND lot_id=$2 ON CONFLICT DO NOTHING`,
    [access.org_id, entry.lotId, entry.caseId])
  }

  async function write(request: FastifyRequest, operation: string, input: unknown[],
    run: (tx: PoolClient, access: AuthorizedActor) => Promise<{ status: number; body: unknown }>) {
    return withAccess(request, 'write', 'inventory', async (tx, access) => {
      if (operation === 'incoming_quality_decision') qualityReader(access)
      else qa(access)
      if (operation === 'incoming_quality_assign') await scopedLot(tx, access, String(input[0]))
      if (['incoming_quality_report', 'incoming_quality_review', 'incoming_quality_decision'].includes(operation)) {
        await findCase(tx, access, String(input[0]))
      }
      return command(tx, request, access.org_id, access.employee_id, operation, input, () => run(tx, access))
    })
  }
  registerOpeningQuality(api, { withAccess, command, fail }, scopedLot)
  registerIncomingFiles(api, { withAccess, fail }, (tx, access, id) => findCase(tx, access, id))
  const itemParams = object({ itemId: uuid })
  const caseParams = object({ caseId: uuid })
  const lotParams = object({ lotId: uuid })
  const nonnegative = { type: 'integer', minimum: 0, maximum: 2_147_483_646 }

  api.get<{ Params: { itemId: string } }>('/incoming-quality/items/:itemId/versions', { schema: { params: itemParams } },
    request => withAccess(request, 'read', 'inventory', async (tx, access) => {
      qa(access)
      const { rows } = await tx.query(`SELECT ${versionColumns} FROM incoming_quality_versions
        WHERE org_id=$1 AND item_id=$2 ORDER BY revision DESC`, [access.org_id, request.params.itemId])
      return { versions: rows }
    }))
  api.post<{ Params: { itemId: string }; Body: VersionCommand }>('/incoming-quality/items/:itemId/versions', {
    schema: { params: itemParams, body: object({ baseRevision: nonnegative, required: { type: 'boolean' },
      criteria, program: text(500), reason: text(800) }, ['baseRevision', 'required', 'criteria', 'reason']) },
  }, async (request, reply) => {
    const id = request.params.itemId.toLowerCase()
    const body = request.body
    const outcome = await write(request, 'incoming_requirements_publish', [id, body], async (tx, access) => {
      qa(access)
      const item = await tx.query("SELECT 1 FROM items WHERE org_id=$1 AND id=$2 AND kind IN ('raw','material')", [access.org_id, id])
      if (!item.rowCount) return missing()
      const prior = (await tx.query<{ revision: number; required: boolean }>(
        'SELECT revision,required FROM incoming_quality_versions WHERE org_id=$1 AND item_id=$2 ORDER BY revision DESC LIMIT 1',
        [access.org_id, id])).rows[0]
      if ((prior?.revision ?? 0) !== body.baseRevision) return stale()
      if (body.required ? !body.program || !body.criteria.length : body.program || body.criteria.length || !prior?.required) {
        return invalid('Заполните критерии и программу для включения. Исключить можно включённый материал.')
      }
      const fields = body.criteria.map(row => ({ field: row.field.trim(), unit: row.unit.trim(),
        criterion: row.criterion.trim(), method: row.method.trim() }))
      if (new Set(fields.map(field => field.field)).size !== fields.length) return invalid('Поля контроля должны отличаться.')
      const { rows } = await tx.query(`INSERT INTO incoming_quality_versions
        (org_id,id,item_id,revision,effective_at,author_id,required,criteria,program,reason)
        VALUES ($1,$2,$3,$4,clock_timestamp(),$5,$6,$7,$8,$9) RETURNING ${versionColumns}`,
      [access.org_id, randomUUID(), id, body.baseRevision + 1, access.employee_id, body.required,
        JSON.stringify(fields), body.program?.trim() ?? '', body.reason.trim()])
      await audit(tx, access.org_id, 'incoming_requirements_published', { actor: access.employee_id,
        device: access.device_id, detail: { itemId: id, versionId: rows[0].versionId } })
      return { status: 201, body: rows[0] }
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  api.get<{ Querystring: { lotId?: string } }>('/incoming-quality/cases', {
    schema: { querystring: object({ lotId: uuid }, []) },
  }, request => withAccess(request, 'read', 'inventory', async (tx, access) => {
    qualityReader(access)
    const { rows } = await tx.query(`
      SELECT * FROM (${caseQuery} WHERE ${caseScope} AND ($4::uuid IS NULL OR c.lot_id=$4)) cases
      WHERE $4::uuid IS NOT NULL OR state IN ('review','pending','negative','awaiting_decision')
      ORDER BY "createdAt" DESC, "caseId" LIMIT 200`, [...scope(access), request.query.lotId ?? null])
    return { cases: rows }
  }))

  api.get<{ Params: { caseId: string } }>('/incoming-quality/cases/:caseId', { schema: { params: caseParams } },
    request => withAccess(request, 'read', 'inventory', async (tx, access) => {
      qualityReader(access)
      const entry = await findCase(tx, access, request.params.caseId)
      const { rows } = await tx.query(`
        SELECT r.id AS "reportId", r.number, r.inspected_on::text AS "inspectedOn", r.version_id AS "versionId",
          r.created_at AS "createdAt", r.author_id AS "authorId", r.program, r.attempt, r.observations, r.results, r.observation_note AS "observationNote",
          d.conclusion, d.reason, d.author_id AS "decisionAuthorId",
          ARRAY(SELECT f.file_id FROM quality_report_files f WHERE (f.org_id,f.report_id)=(r.org_id,r.id)) AS "fileIds"
        FROM quality_reports r LEFT JOIN quality_decisions d ON (d.org_id,d.report_id)=(r.org_id,r.id)
        WHERE r.org_id=$1 AND r.case_id=$2 ORDER BY r.attempt`, [access.org_id, entry.caseId])
      return { ...entry, reports: rows }
    }))

  api.post<{ Params: { lotId: string }; Body: { versionId: string; reason: string } }>('/incoming-quality/lots/:lotId/assign', {
    schema: { params: lotParams, body: object({ versionId: uuid, reason: text(800) }) },
  }, async (request, reply) => {
    const lotId = request.params.lotId.toLowerCase()
    const { versionId, reason } = request.body
    const outcome = await write(request, 'incoming_quality_assign', [lotId, request.body], async (tx, access) => {
      qa(access)
      const item = await scopedLot(tx, access, lotId)
      const version = await tx.query(`SELECT 1 FROM incoming_quality_versions
        WHERE org_id=$1 AND item_id=$2 AND id=$3 AND required`, [access.org_id, item.item_id, versionId])
      if (!version.rowCount) return missing()
      const open = await tx.query(`SELECT 1 FROM active_quality_holds h
        JOIN stock_positions p ON (p.org_id,p.id)=(h.org_id,h.position_id)
        WHERE p.org_id=$1 AND p.lot_id=$2 AND h.incoming_case_id IS NOT NULL`, [access.org_id, lotId])
      if (open.rowCount) return stale()
      const caseId = randomUUID()
      await tx.query(`INSERT INTO incoming_quality_cases (org_id,id,lot_id,item_id,author_id,kind,version_id,reason)
        VALUES ($1,$2,$3,$4,$5,'assigned',$6,$7)`, [access.org_id, caseId, lotId, item.item_id, access.employee_id, versionId, reason.trim()])
      await tx.query(`INSERT INTO quality_holds (org_id,position_id,incoming_case_id,reason)
        SELECT org_id,id,$3,'incoming_quality' FROM stock_positions WHERE org_id=$1 AND lot_id=$2`, [access.org_id, lotId, caseId])
      return { status: 201, body: await findCase(tx, access, caseId) }
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  api.post<{ Params: { caseId: string }; Body: { confirmedArrivedAt?: string; legacyVersionId?: string; reason: string } }>(
    '/incoming-quality/cases/:caseId/review', {
      schema: { params: caseParams, body: object({ confirmedArrivedAt: dateTime, legacyVersionId: uuid, reason: text(800) }, ['reason']) },
    }, async (request, reply) => {
      const caseId = request.params.caseId.toLowerCase()
      const body = request.body
      const outcome = await write(request, 'incoming_quality_review', [caseId, body], async (tx, access) => {
        qa(access)
        const entry = await findCase(tx, access, caseId)
        if (entry.state !== 'review') return stale()
        let versionId: string | null = null
        let resolvedAt: Date | null = null
        if (entry.kind === 'legacy') {
          if (!body.legacyVersionId || body.confirmedArrivedAt) return invalid('Выберите версию с требованиями для старой блокировки.')
          const version = await tx.query(`SELECT 1 FROM incoming_quality_versions
            WHERE org_id=$1 AND item_id=$2 AND id=$3 AND required`, [access.org_id, entry.itemId, body.legacyVersionId])
          if (!version.rowCount) return missing()
          versionId = body.legacyVersionId
        } else {
          if (!body.confirmedArrivedAt || body.legacyVersionId) return invalid('Подтвердите фактическое время поступления.')
          resolvedAt = new Date(body.confirmedArrivedAt)
          if (!entry.receivedAt || !Number.isFinite(+resolvedAt) || +resolvedAt > +entry.receivedAt) {
            return invalid('Поступление должно предшествовать получению события сервером.')
          }
          versionId = (await versionAt(tx, access.org_id, entry.itemId, resolvedAt))?.versionId ?? null
        }
        await tx.query(`INSERT INTO incoming_quality_reviews (org_id,case_id,item_id,version_id,author_id,resolved_arrived_at,reason)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [access.org_id, caseId, entry.itemId, versionId, access.employee_id, resolvedAt, body.reason.trim()])
        return { status: 201, body: await findCase(tx, access, caseId) }
      })
      return reply.code(outcome.status).send(outcome.body)
    })

  api.post<{ Params: { caseId: string }; Body: Report }>('/incoming-quality/cases/:caseId/reports', {
    schema: { params: caseParams, body: object({ number: text(120), inspectedOn: { type: 'string', format: 'date' },
      expectedAttempt: nonnegative, repeatProgram: text(500),
      observations: { type: 'array', minItems: 1, maxItems: 40, items: observation },
      results: { type: 'array', minItems: 1, maxItems: 40, items: result },
      conclusion: { enum: ['positive', 'negative', 'pending_decision'] }, reason: text(800),
      fileIds: { type: 'array', items: uuid, maxItems: 40, uniqueItems: true } },
    ['number', 'inspectedOn', 'expectedAttempt', 'observations', 'results', 'conclusion', 'reason']) },
  }, async (request, reply) => {
    const caseId = request.params.caseId.toLowerCase()
    const body = request.body
    const outcome = await write(request, 'incoming_quality_report', [caseId, body], async (tx, access) => {
      const entry = await findCase(tx, access, caseId)
      if (!['pending', 'negative'].includes(entry.state) || entry.attempt !== body.expectedAttempt) return stale()
      if (body.conclusion === 'pending_decision' && entry.state !== 'negative') {
        return invalid('Первичный входной контроль оформляет ОТК.')
      }
      if (Boolean(body.repeatProgram) !== (entry.state === 'negative')) {
        return invalid('Для повторного контроля укажите утверждённую программу.')
      }
      const expected = entry.criteria.map(value => value.field).sort()
      const matches = (rows: { field: string }[]) => JSON.stringify(rows.map(row => row.field).sort()) === JSON.stringify(expected)
      if (!matches(body.observations) || !matches(body.results) ||
          (body.conclusion === 'positive' && (body.results.some(row => row.result !== 'conforms') ||
            body.observations.some(row => row.value === undefined)))) return invalid('Проверьте первичные данные и результаты по требованиям акта.')
      const fileIds = body.fileIds?.map(id => id.toLowerCase()) ?? []
      if (fileIds.length) {
        const verified = await tx.query(`SELECT 1 FROM file_attachments WHERE org_id=$1 AND case_id=$2
          AND id=ANY($3::uuid[]) AND verified_at IS NOT NULL`, [access.org_id, caseId, fileIds])
        if (verified.rowCount !== fileIds.length) return invalid('Оригиналы ещё не подтверждены или относятся к другой записи.')
      }
      const id = randomUUID()
      const inserted = await tx.query(`INSERT INTO quality_reports
        (org_id,id,case_id,item_id,version_id,number,inspected_on,author_id,attempt,program,observations,results,observation_note)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13
        WHERE NOT EXISTS (SELECT FROM server_events WHERE org_id=$1 AND kind='opening_quality_decided'
          AND original::jsonb->'payload'->>'number'=$6)
        ON CONFLICT (org_id,number) DO NOTHING`,
      [access.org_id, id, caseId, entry.itemId, entry.versionId, body.number.trim(), body.inspectedOn, access.employee_id,
        entry.attempt + 1, body.repeatProgram?.trim() ?? entry.program,
        JSON.stringify(body.observations), JSON.stringify(body.results), body.reason.trim()])
      if (!inserted.rowCount) return fail(409, 'report_number_conflict', 'Номер акта уже используется.')
      if (body.conclusion === 'negative') await holdLot(tx, access, entry)
      if (body.conclusion !== 'pending_decision') {
        await tx.query(`INSERT INTO quality_decisions (org_id,report_id,author_id,conclusion,reason) VALUES ($1,$2,$3,$4,$5)`,
          [access.org_id, id, access.employee_id, body.conclusion, body.reason.trim()])
      }
      if (fileIds.length) {
        await tx.query(`INSERT INTO quality_report_files (org_id,report_id,file_id) SELECT $1,$2,unnest($3::uuid[])`,
          [access.org_id, id, fileIds])
      }
      await audit(tx, access.org_id, 'incoming_quality_reported', { actor: access.employee_id,
        device: access.device_id, detail: { caseId, reportId: id, conclusion: body.conclusion } })
      return { status: 201, body: { reportId: id, caseId, attempt: entry.attempt + 1, versionId: entry.versionId, conclusion: body.conclusion } }
    })
    return reply.code(outcome.status).send(outcome.body)
  })
  api.post<{ Params: { caseId: string; reportId: string }; Body: Decision }>('/incoming-quality/cases/:caseId/reports/:reportId/decision', {
    schema: { params: object({ caseId: uuid, reportId: uuid }), body: object({ conclusion: { enum: ['positive', 'negative'] }, reason: text(800) }) },
  }, async (request, reply) => {
    const caseId = request.params.caseId.toLowerCase()
    const reportId = request.params.reportId.toLowerCase()
    const body = request.body
    const outcome = await write(request, 'incoming_quality_decision', [caseId, reportId, body], async (tx, access) => {
      const entry = await findCase(tx, access, caseId)
      if (entry.state !== 'awaiting_decision') return stale()
      const report = (await tx.query<Pick<Report, 'observations' | 'results'>>(`
        SELECT observations,results FROM quality_reports WHERE org_id=$1 AND case_id=$2 AND id=$3 AND attempt=$4`,
      [access.org_id, caseId, reportId, entry.attempt])).rows[0]
      if (!report) return missing()
      if (body.conclusion === 'positive' && (report.results.some(row => row.result !== 'conforms') ||
          report.observations.some(row => row.value === undefined))) return invalid('Первичные данные и результаты не подтверждают соответствие.')
      if (body.conclusion === 'negative') await holdLot(tx, access, entry)
      await tx.query(`INSERT INTO quality_decisions (org_id,report_id,author_id,conclusion,reason) VALUES ($1,$2,$3,$4,$5)`,
        [access.org_id, reportId, access.employee_id, body.conclusion, body.reason.trim()])
      await audit(tx, access.org_id, 'incoming_quality_decided', { actor: access.employee_id,
        device: access.device_id, detail: { caseId, reportId, conclusion: body.conclusion } })
      return { status: 201, body: { reportId, caseId, conclusion: body.conclusion } }
    })
    return reply.code(outcome.status).send(outcome.body)
  })

}
