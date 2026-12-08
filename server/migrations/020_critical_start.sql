ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt','critical_start_authorized') AND draft_id IS NULL));

CREATE TABLE start_authorizations (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  operation_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_version_id uuid NOT NULL,
  event_id uuid NOT NULL UNIQUE,
  employee_id uuid NOT NULL,
  device_id uuid NOT NULL,
  access_revision bigint NOT NULL,
  approval_epoch bigint NOT NULL,
  assignment_revision integer NOT NULL,
  max_quantity finite_quantity NOT NULL CHECK (max_quantity > 0),
  unit text NOT NULL,
  authorized_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  used_at timestamptz,
  UNIQUE (org_id, id),
  UNIQUE (org_id, operation_id),
  FOREIGN KEY (org_id, order_id, order_version_id, operation_id) REFERENCES operations (org_id, order_id, order_version_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
);

ALTER TABLE reservations ADD COLUMN authorization_id uuid,
  ADD FOREIGN KEY (org_id, authorization_id) REFERENCES start_authorizations (org_id, id),
  ADD UNIQUE (authorization_id, position_id);
