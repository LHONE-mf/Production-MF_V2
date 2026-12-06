CREATE TABLE operation_issues (
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_version_id uuid NOT NULL,
  operation_id uuid PRIMARY KEY,
  author_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (org_id, order_id, order_version_id, operation_id)
    REFERENCES operations (org_id, order_id, order_version_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id)
);
