ALTER TABLE operation_issues ADD UNIQUE (org_id, operation_id);

CREATE TABLE material_requests (
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_version_id uuid NOT NULL,
  operation_id uuid PRIMARY KEY,
  author_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  materials jsonb NOT NULL CHECK (jsonb_typeof(materials) = 'array' AND materials <> '[]'::jsonb),
  FOREIGN KEY (org_id, operation_id) REFERENCES operation_issues (org_id, operation_id),
  FOREIGN KEY (org_id, order_id, order_version_id, operation_id)
    REFERENCES operations (org_id, order_id, order_version_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id)
);
