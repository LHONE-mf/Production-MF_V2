-- An open mix has no output position yet. Its operation identifies the WIP.
CREATE TABLE mix_version_errors (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  version_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  start_id uuid,
  severity text NOT NULL CHECK (severity IN ('critical','noncritical')),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  author_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id,order_id,severity),
  FOREIGN KEY (org_id,order_id,version_id,operation_id) REFERENCES operations(org_id,order_id,order_version_id,id),
  FOREIGN KEY (org_id,start_id) REFERENCES start_authorizations(org_id,id),
  FOREIGN KEY (org_id,author_id) REFERENCES employees(org_id,id)
);

ALTER TABLE order_decisions DROP CONSTRAINT order_decisions_check,
  ADD CHECK (applicability IS NULL OR (
    action IN ('approve','force_approve')
    AND jsonb_typeof(applicability->'reason') = 'string' AND applicability ? 'reason'
    AND length(btrim(applicability->>'reason')) BETWEEN 1 AND 500
    AND (applicability - 'reason' = '{"kind":"planned","continuation":"current_cycle"}'
      OR (applicability - ARRAY['reason','errorId'] = '{"kind":"noncritical","continuation":"current_cycle"}'
        AND applicability ? 'errorId' AND jsonb_typeof(applicability->'errorId')='string'))
  ));

-- A critical escalation dominates any earlier permission, including after a retry.
CREATE VIEW current_mix_errors AS
    SELECT DISTINCT ON (e.org_id,e.order_id) e.*,
      e.severity='noncritical' AND EXISTS (
        SELECT FROM order_decisions d
        JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(d.org_id,d.order_id,d.version_id)
        JOIN start_authorizations a ON (a.org_id,a.operation_id,a.id)=(e.org_id,e.operation_id,e.start_id)
        WHERE (d.org_id,d.order_id,v.base_version_id)=(e.org_id,e.order_id,e.version_id)
          AND v.proposal AND a.used_at IS NOT NULL AND d.at>=e.at
          AND d.applicability->>'errorId'=e.id::text
      ) AS permitted
    FROM mix_version_errors e
    ORDER BY e.org_id,e.order_id,e.severity='critical' DESC;
