CREATE TABLE operation_assignments (
  operation_id uuid PRIMARY KEY REFERENCES operation_issues (operation_id),
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_version_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  author_id uuid NOT NULL,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (org_id, order_id, order_version_id, operation_id)
    REFERENCES operations (org_id, order_id, order_version_id, id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id)
);
