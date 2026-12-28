-- Originals written before revisions are always the first handoff.
CREATE UNIQUE INDEX mixing_submission_revision ON server_events
  (org_id, ((original::jsonb->>'startAuthorizationId')::uuid),
   (coalesce((original::jsonb->>'revision')::integer, 1)))
  WHERE kind='mixing_submitted';
DROP INDEX one_mixing_submission_per_start;
