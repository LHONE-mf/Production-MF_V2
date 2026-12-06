ALTER TABLE operation_assignments
  ALTER COLUMN employee_id DROP NOT NULL,
  ADD COLUMN crew_employee_ids uuid[],
  ADD COLUMN responsible_employee_id uuid,
  ADD FOREIGN KEY (org_id, responsible_employee_id) REFERENCES employees (org_id, id),
  ADD CHECK (
    (employee_id IS NOT NULL AND crew_employee_ids IS NULL AND responsible_employee_id IS NULL)
    OR (
      employee_id IS NULL AND crew_employee_ids IS NOT NULL AND revision = 1
      AND cardinality(crew_employee_ids) >= 2 AND array_position(crew_employee_ids, NULL) IS NULL
      AND (responsible_employee_id IS NULL OR responsible_employee_id = ANY (crew_employee_ids))
    )
  );

CREATE OR REPLACE VIEW current_operation_assignments AS
SELECT DISTINCT ON (operation_id)
  org_id, order_id, order_version_id, operation_id, employee_id, author_id, reason, at, revision,
  crew_employee_ids, responsible_employee_id
FROM operation_assignments
ORDER BY operation_id, revision DESC;
