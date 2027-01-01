-- NULL preserves ordinary decisions and historical proposals without granting permission.
ALTER TABLE order_decisions ADD COLUMN applicability jsonb CHECK (
  applicability IS NULL OR (
    action IN ('approve', 'force_approve')
    AND applicability @> '{"kind":"planned","continuation":"current_cycle"}'
    AND applicability ? 'reason'
    AND jsonb_typeof(applicability->'reason') = 'string'
    AND length(btrim(applicability->>'reason')) BETWEEN 1 AND 500
    AND applicability - 'reason' = '{"kind":"planned","continuation":"current_cycle"}'
  )
);
