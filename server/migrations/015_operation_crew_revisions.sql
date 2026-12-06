ALTER TABLE operation_assignments
  DROP CONSTRAINT operation_assignments_check1,
  ADD CONSTRAINT operation_assignment_subject_check CHECK (
    (employee_id IS NOT NULL AND crew_employee_ids IS NULL AND responsible_employee_id IS NULL)
    OR (
      employee_id IS NULL AND crew_employee_ids IS NOT NULL
      AND cardinality(crew_employee_ids) >= 2 AND array_position(crew_employee_ids, NULL) IS NULL
      AND (responsible_employee_id IS NULL OR responsible_employee_id = ANY (crew_employee_ids))
    )
  );
