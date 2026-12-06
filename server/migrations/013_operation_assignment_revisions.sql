ALTER TABLE operation_assignments
  ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  ALTER COLUMN reason DROP NOT NULL,
  DROP CONSTRAINT operation_assignments_pkey,
  ADD PRIMARY KEY (operation_id, revision),
  ADD CHECK (revision > 1 OR reason IS NOT NULL);

CREATE VIEW current_operation_assignments AS
SELECT DISTINCT ON (operation_id)
  org_id, order_id, order_version_id, operation_id, employee_id, author_id, reason, at, revision
FROM operation_assignments
ORDER BY operation_id, revision DESC;
