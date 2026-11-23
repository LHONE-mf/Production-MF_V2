-- C0: проект структуры PostgreSQL 15+. Не исполнять как миграцию.
-- UUID выдаёт клиент или сервис до записи. Количества в базовой единице items.
-- Совпадение tenant по всем ссылкам и переходы проверяются сервером в транзакции.
-- История принадлежит владельцу схемы; runtime для неё получает SELECT/INSERT.
-- Текущие статусы и счётчики ниже — проекции; см. docs/20 и docs/23.
CREATE TABLE organizations (
  id uuid PRIMARY KEY, name text NOT NULL
);
CREATE TABLE workshops (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, code text NOT NULL,
  UNIQUE (org_id, code)
);
CREATE TABLE employees (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, login text NOT NULL, name text NOT NULL,
  role text NOT NULL CHECK (role IN ('chief','technologist','supervisor','operator','warehouse','qa')),
  password_hash text NOT NULL CHECK (password_hash LIKE '$argon2id$%'), must_change_password boolean NOT NULL,
  blocked_at timestamptz, UNIQUE (org_id, login)
);
CREATE UNIQUE INDEX single_active_chief ON employees (org_id) WHERE role = 'chief' AND blocked_at IS NULL;
CREATE TABLE employee_workshops (
  employee_id uuid REFERENCES employees, workshop_id uuid REFERENCES workshops, PRIMARY KEY (employee_id, workshop_id)
);
CREATE TABLE crews (
  id uuid PRIMARY KEY, workshop_id uuid NOT NULL REFERENCES workshops, name text NOT NULL
);
CREATE TABLE crew_members (
  crew_id uuid REFERENCES crews, employee_id uuid REFERENCES employees, PRIMARY KEY (crew_id, employee_id)
);
CREATE TABLE devices (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, public_key bytea NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('pending','approved','revoked')), approval_epoch bigint NOT NULL CHECK (approval_epoch >= 0)
);
CREATE TABLE sessions (
  id uuid PRIMARY KEY, employee_id uuid NOT NULL REFERENCES employees, device_id uuid REFERENCES devices,
  token_hash bytea UNIQUE NOT NULL, expires_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE INDEX sessions_employee ON sessions (employee_id) WHERE revoked_at IS NULL;
CREATE TABLE offline_permits (
  id uuid PRIMARY KEY, employee_id uuid NOT NULL REFERENCES employees, device_id uuid NOT NULL REFERENCES devices,
  approval_epoch bigint NOT NULL, issued_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  key_id text NOT NULL, claims jsonb NOT NULL,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '24 hours')
);
CREATE TABLE security_audit (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, actor_id uuid REFERENCES employees,
  employee_id uuid REFERENCES employees, device_id uuid REFERENCES devices, action text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(), reason text, detail jsonb NOT NULL
);

CREATE TABLE server_events (
  event_id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations,
  author_id uuid NOT NULL REFERENCES employees, device_id uuid REFERENCES devices,
  event_type text NOT NULL, physical_action_id uuid, occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  envelope_version integer NOT NULL CHECK (envelope_version > 0),
  original bytea NOT NULL, content_hash bytea NOT NULL CHECK (octet_length(content_hash) = 32)
);
CREATE INDEX events_author_time ON server_events (author_id, received_at);
CREATE TABLE event_processing (
  event_id uuid REFERENCES server_events, revision bigint CHECK (revision > 0),
  status text NOT NULL CHECK (status IN ('received','waiting_dependency','waiting_file','applied','rejected','conflict')),
  reason_code text, canonical_event_id uuid REFERENCES server_events, actor_id uuid REFERENCES employees,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (event_id, revision),
  CHECK (status IN ('received','applied') OR reason_code IS NOT NULL)
);
CREATE TABLE event_dependencies (
  event_id uuid REFERENCES server_events, required_event_id uuid,
  PRIMARY KEY (event_id, required_event_id), CHECK (event_id <> required_event_id)
);
CREATE INDEX dependency_waiters ON event_dependencies (required_event_id);
CREATE TABLE physical_actions (
  org_id uuid REFERENCES organizations, physical_action_id uuid,
  applied_by_event_id uuid NOT NULL UNIQUE REFERENCES server_events,
  action_hash bytea NOT NULL CHECK (octet_length(action_hash) = 32),
  PRIMARY KEY (org_id, physical_action_id)
);

CREATE TABLE tech_cards (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, code text NOT NULL, UNIQUE (org_id, code)
);
CREATE TABLE tech_card_versions (
  id uuid PRIMARY KEY, card_id uuid NOT NULL REFERENCES tech_cards, version integer NOT NULL CHECK (version > 0),
  base_version_id uuid REFERENCES tech_card_versions, author_id uuid NOT NULL REFERENCES employees,
  at timestamptz NOT NULL, reason text NOT NULL, requirements jsonb NOT NULL, UNIQUE (card_id, version)
);
-- Each draft edit appends a version. Published and withdrawal decisions have their own audit trail.
CREATE TABLE tech_card_version_decisions (
  event_id uuid PRIMARY KEY REFERENCES server_events, version_id uuid NOT NULL REFERENCES tech_card_versions,
  status text NOT NULL CHECK (status IN ('published','withdrawn')),
  severity text CHECK (severity IN ('critical','noncritical')), reason text NOT NULL,
  UNIQUE (version_id, status), CHECK (status <> 'withdrawn' OR severity IS NOT NULL)
);
CREATE TABLE production_order_drafts (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES employees, revision bigint NOT NULL CHECK (revision > 0),
  spec jsonb NOT NULL, updated_at timestamptz NOT NULL
);
CREATE TABLE production_orders (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, number text NOT NULL, priority integer NOT NULL,
  status text NOT NULL CHECK (status IN ('submitted','approved','active','completed')),
  created_by uuid NOT NULL REFERENCES employees, copied_from_id uuid REFERENCES production_orders, UNIQUE (org_id, number)
);
CREATE TABLE production_order_versions (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES production_orders, version integer NOT NULL CHECK (version > 0),
  base_version_id uuid REFERENCES production_order_versions, tech_card_version_id uuid REFERENCES tech_card_versions,
  author_id uuid NOT NULL REFERENCES employees, at timestamptz NOT NULL, reason text NOT NULL,
  requirements jsonb NOT NULL, planned_result jsonb NOT NULL, UNIQUE (order_id, version), UNIQUE (order_id, id)
);
CREATE TABLE document_proposals (
  id uuid PRIMARY KEY, event_id uuid NOT NULL UNIQUE REFERENCES server_events,
  base_order_version_id uuid REFERENCES production_order_versions, base_card_version_id uuid REFERENCES tech_card_versions,
  proposed jsonb NOT NULL, CHECK (num_nonnulls(base_order_version_id, base_card_version_id) = 1)
);
CREATE TABLE operations (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES production_orders, workshop_id uuid NOT NULL REFERENCES workshops,
  order_version_id uuid NOT NULL, stage text NOT NULL, status text NOT NULL
    CHECK (status IN ('planned','active','stopped','closed')),
  critical boolean NOT NULL, queue_rank integer, UNIQUE (order_id, id),
  FOREIGN KEY (order_id, order_version_id) REFERENCES production_order_versions (order_id, id)
);
CREATE INDEX ops_workshop_status ON operations (workshop_id, status, queue_rank);
CREATE INDEX ops_order_status ON operations (order_id, status);
CREATE TABLE operation_dependencies (
  order_id uuid REFERENCES production_orders, predecessor_id uuid, successor_id uuid,
  PRIMARY KEY (order_id, predecessor_id, successor_id),
  FOREIGN KEY (order_id, predecessor_id) REFERENCES operations (order_id, id),
  FOREIGN KEY (order_id, successor_id) REFERENCES operations (order_id, id),
  CHECK (predecessor_id <> successor_id)
);
CREATE INDEX operation_predecessors ON operation_dependencies (order_id, successor_id);
CREATE TABLE operation_assignments (
  id uuid PRIMARY KEY, operation_id uuid NOT NULL REFERENCES operations, employee_id uuid REFERENCES employees,
  crew_id uuid REFERENCES crews, responsible_id uuid REFERENCES employees,
  assigned_by_event uuid NOT NULL REFERENCES server_events, ended_by_event uuid REFERENCES server_events,
  CHECK (num_nonnulls(employee_id, crew_id) = 1)
);
CREATE INDEX active_assignments ON operation_assignments (operation_id) WHERE ended_by_event IS NULL;
CREATE TABLE operation_version_acknowledgements (
  operation_id uuid REFERENCES operations, employee_id uuid REFERENCES employees, version_id uuid REFERENCES production_order_versions,
  event_id uuid NOT NULL UNIQUE REFERENCES server_events, PRIMARY KEY (operation_id, employee_id, version_id)
);
CREATE TABLE start_authorizations (
  id uuid PRIMARY KEY, event_id uuid NOT NULL UNIQUE REFERENCES server_events, operation_id uuid NOT NULL REFERENCES operations,
  order_version_id uuid NOT NULL REFERENCES production_order_versions, employee_id uuid NOT NULL REFERENCES employees,
  device_id uuid REFERENCES devices, max_quantity numeric NOT NULL CHECK (max_quantity > 0), unit text NOT NULL,
  authorized_at timestamptz NOT NULL
);

CREATE TABLE items (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, sku text NOT NULL, name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('raw','material','intermediate','finished')), unit text NOT NULL,
  draft_id uuid REFERENCES production_order_drafts, proposed_order_id uuid REFERENCES production_orders,
  published_at timestamptz, UNIQUE (org_id, sku),
  CHECK (published_at IS NOT NULL OR num_nonnulls(draft_id, proposed_order_id) = 1)
);
CREATE TABLE lots (
  id uuid PRIMARY KEY, item_id uuid NOT NULL REFERENCES items, number text NOT NULL, manufacturer text,
  supplier_lot text, operation_id uuid REFERENCES operations, created_event_id uuid NOT NULL REFERENCES server_events,
  original_expires_at timestamptz, attributes jsonb NOT NULL, UNIQUE (item_id, number)
);
CREATE TABLE handling_units (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, lot_id uuid NOT NULL REFERENCES lots,
  code text NOT NULL, kind text NOT NULL, indivisible boolean NOT NULL, grade text,
  UNIQUE (org_id, code), UNIQUE (lot_id, id)
);
CREATE TABLE locations (
  id uuid PRIMARY KEY, workshop_id uuid NOT NULL REFERENCES workshops, parent_id uuid REFERENCES locations,
  code text NOT NULL, UNIQUE (workshop_id, code), CHECK (parent_id <> id)
);
CREATE TABLE stock_positions (
  id uuid PRIMARY KEY, lot_id uuid NOT NULL REFERENCES lots, handling_unit_id uuid, location_id uuid NOT NULL REFERENCES locations,
  physical_quantity numeric NOT NULL CHECK (physical_quantity >= 0),
  quality_state text NOT NULL CHECK (quality_state IN ('unknown','eligible','restricted')),
  revision bigint NOT NULL CHECK (revision > 0),
  FOREIGN KEY (lot_id, handling_unit_id) REFERENCES handling_units (lot_id, id),
  UNIQUE NULLS NOT DISTINCT (lot_id, handling_unit_id, location_id)
);
CREATE INDEX positions_location ON stock_positions (location_id);
CREATE TABLE reservations (
  id uuid PRIMARY KEY, position_id uuid NOT NULL REFERENCES stock_positions, operation_id uuid NOT NULL REFERENCES operations,
  authorization_id uuid NOT NULL REFERENCES start_authorizations, quantity numeric NOT NULL CHECK (quantity > 0),
  remaining numeric NOT NULL CHECK (remaining >= 0 AND remaining <= quantity),
  status text NOT NULL CHECK (status IN ('active','consumed','released')), CHECK ((status = 'active') = (remaining > 0))
);
CREATE INDEX reservation_position ON reservations (position_id, status);
CREATE TABLE stock_movements (
  id uuid PRIMARY KEY, event_id uuid NOT NULL REFERENCES server_events, line integer NOT NULL CHECK (line > 0),
  position_id uuid NOT NULL REFERENCES stock_positions, reservation_id uuid REFERENCES reservations,
  kind text NOT NULL CHECK (kind IN ('inbound','issue','consumption','return','dispatch','receipt','writeoff','adjustment','output')),
  delta numeric NOT NULL CHECK (delta <> 0), UNIQUE (event_id, line)
);
CREATE INDEX movements_position ON stock_movements (position_id);
CREATE TABLE transfers (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, number text NOT NULL,
  dispatch_event_id uuid NOT NULL UNIQUE REFERENCES server_events, source_position_id uuid NOT NULL REFERENCES stock_positions,
  destination_id uuid NOT NULL REFERENCES locations, sent_quantity numeric NOT NULL CHECK (sent_quantity > 0),
  UNIQUE (org_id, number)
);
CREATE TABLE transfer_receipts (
  id uuid PRIMARY KEY, transfer_id uuid NOT NULL REFERENCES transfers, event_id uuid NOT NULL UNIQUE REFERENCES server_events,
  position_id uuid NOT NULL REFERENCES stock_positions, quantity numeric NOT NULL CHECK (quantity > 0),
  damaged_quantity numeric NOT NULL CHECK (damaged_quantity >= 0 AND damaged_quantity <= quantity)
);
CREATE INDEX receipts_transfer ON transfer_receipts (transfer_id);
CREATE TABLE transfer_discrepancies (
  id uuid PRIMARY KEY, transfer_id uuid NOT NULL REFERENCES transfers, event_id uuid NOT NULL REFERENCES server_events,
  previous_id uuid REFERENCES transfer_discrepancies, unresolved_quantity numeric NOT NULL CHECK (unresolved_quantity >= 0),
  reason text NOT NULL
);
CREATE TABLE lot_genealogy (
  id uuid PRIMARY KEY, source_lot_id uuid NOT NULL REFERENCES lots, result_lot_id uuid NOT NULL REFERENCES lots,
  operation_id uuid NOT NULL REFERENCES operations, movement_id uuid NOT NULL REFERENCES stock_movements,
  result_event_id uuid NOT NULL REFERENCES server_events, used_quantity numeric NOT NULL CHECK (used_quantity > 0),
  CHECK (source_lot_id <> result_lot_id), UNIQUE (movement_id, result_lot_id)
);
CREATE INDEX genealogy_source ON lot_genealogy (source_lot_id);
CREATE INDEX genealogy_result ON lot_genealogy (result_lot_id);
CREATE TABLE operation_objects (
  id uuid PRIMARY KEY, operation_id uuid NOT NULL REFERENCES operations, lot_id uuid REFERENCES lots,
  code text NOT NULL, kind text NOT NULL CHECK (kind IN ('individual','batch_group')),
  quantity integer NOT NULL CHECK (quantity > 0), event_id uuid NOT NULL REFERENCES server_events,
  UNIQUE (operation_id, code), CHECK (kind <> 'individual' OR quantity = 1)
);

CREATE TABLE measurements (
  id uuid PRIMARY KEY, event_id uuid NOT NULL REFERENCES server_events, operation_id uuid NOT NULL REFERENCES operations,
  order_version_id uuid NOT NULL REFERENCES production_order_versions, lot_id uuid REFERENCES lots,
  object_id uuid REFERENCES operation_objects, parameter text NOT NULL, sample_context jsonb NOT NULL,
  original_value jsonb NOT NULL, unit text
);
CREATE INDEX measurement_operation ON measurements (operation_id);
CREATE TABLE measurement_corrections (
  id uuid PRIMARY KEY, measurement_id uuid NOT NULL REFERENCES measurements, event_id uuid NOT NULL REFERENCES server_events,
  previous_id uuid REFERENCES measurement_corrections, permission_event_id uuid REFERENCES server_events,
  old_value jsonb NOT NULL, new_value jsonb NOT NULL, reason text NOT NULL
);
CREATE TABLE quality_criteria (
  id uuid PRIMARY KEY, order_version_id uuid REFERENCES production_order_versions, card_version_id uuid REFERENCES tech_card_versions,
  code text NOT NULL, criterion jsonb NOT NULL, CHECK (num_nonnulls(order_version_id, card_version_id) = 1),
  UNIQUE NULLS NOT DISTINCT (order_version_id, card_version_id, code)
);
CREATE TABLE quality_program_versions (
  id uuid PRIMARY KEY, previous_id uuid REFERENCES quality_program_versions,
  authored_event_id uuid NOT NULL UNIQUE REFERENCES server_events, approved_event_id uuid UNIQUE REFERENCES server_events,
  mode text NOT NULL CHECK (mode IN ('all','sample')), specification jsonb NOT NULL, justification text NOT NULL
);
CREATE TABLE quality_checks (
  id uuid PRIMARY KEY, event_id uuid NOT NULL REFERENCES server_events, lot_id uuid NOT NULL REFERENCES lots,
  measurement_id uuid REFERENCES measurements, criterion_id uuid NOT NULL REFERENCES quality_criteria,
  program_version_id uuid REFERENCES quality_program_versions, result text NOT NULL CHECK (result IN ('pass','fail'))
);
CREATE TABLE quality_reports (
  id uuid PRIMARY KEY, event_id uuid NOT NULL UNIQUE REFERENCES server_events, lot_id uuid NOT NULL REFERENCES lots,
  previous_id uuid REFERENCES quality_reports, report jsonb NOT NULL
);
CREATE TABLE quality_report_checks (
  report_id uuid REFERENCES quality_reports, check_id uuid REFERENCES quality_checks, PRIMARY KEY (report_id, check_id)
);
CREATE TABLE quality_decisions (
  id uuid PRIMARY KEY, event_id uuid NOT NULL UNIQUE REFERENCES server_events, lot_id uuid NOT NULL REFERENCES lots,
  report_id uuid REFERENCES quality_reports, previous_id uuid REFERENCES quality_decisions,
  kind text NOT NULL CHECK (kind IN ('admit','reject','rework','retest','writeoff','final_release')), reason text NOT NULL,
  CHECK (kind <> 'final_release' OR report_id IS NOT NULL)
);
CREATE TABLE quality_holds (
  id uuid PRIMARY KEY, position_id uuid NOT NULL REFERENCES stock_positions, event_id uuid NOT NULL REFERENCES server_events,
  quantity numeric NOT NULL CHECK (quantity > 0), reason text NOT NULL
);
CREATE TABLE quality_hold_releases (
  id uuid PRIMARY KEY, hold_id uuid NOT NULL REFERENCES quality_holds, decision_id uuid NOT NULL REFERENCES quality_decisions,
  quantity numeric NOT NULL CHECK (quantity > 0), UNIQUE (hold_id, decision_id)
);

CREATE TABLE sync_conflicts (
  id uuid PRIMARY KEY, event_id uuid NOT NULL REFERENCES server_events, other_event_id uuid REFERENCES server_events,
  parent_id uuid REFERENCES sync_conflicts, reason_code text NOT NULL, evidence jsonb NOT NULL
);
CREATE TABLE event_variants (
  conflict_id uuid PRIMARY KEY REFERENCES sync_conflicts, author_id uuid NOT NULL REFERENCES employees,
  device_id uuid REFERENCES devices, original bytea NOT NULL, received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  content_hash bytea NOT NULL CHECK (octet_length(content_hash) = 32)
);
CREATE TABLE conflict_reviews (
  id uuid PRIMARY KEY, conflict_id uuid NOT NULL REFERENCES sync_conflicts, event_id uuid NOT NULL REFERENCES server_events,
  evidence jsonb NOT NULL, conclusion text, accounting_only boolean, adjustment_proposal jsonb
);
CREATE TABLE stock_slices (
  id uuid PRIMARY KEY, position_id uuid NOT NULL REFERENCES stock_positions, quantity numeric NOT NULL CHECK (quantity > 0)
);
CREATE INDEX slices_position ON stock_slices (position_id);
-- Each slice is counted once, including when several blocking reasons overlap.
CREATE TABLE stock_slice_blocks (
  id uuid PRIMARY KEY, slice_id uuid NOT NULL REFERENCES stock_slices, reservation_id uuid REFERENCES reservations,
  hold_id uuid REFERENCES quality_holds, conflict_id uuid REFERENCES sync_conflicts,
  CHECK (num_nonnulls(reservation_id, hold_id, conflict_id) = 1),
  UNIQUE NULLS NOT DISTINCT (slice_id, reservation_id, hold_id, conflict_id)
);

CREATE TABLE file_attachments (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, author_id uuid NOT NULL REFERENCES employees,
  byte_length bigint NOT NULL CHECK (byte_length >= 0), sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  media_type text NOT NULL, object_key text UNIQUE, verified_at timestamptz,
  CHECK ((object_key IS NULL) = (verified_at IS NULL))
);
CREATE TABLE event_files (
  event_id uuid REFERENCES server_events, file_id uuid REFERENCES file_attachments,
  required boolean NOT NULL, PRIMARY KEY (event_id, file_id)
);
CREATE INDEX event_file_waiters ON event_files (file_id) WHERE required;
CREATE TABLE file_uploads (
  id uuid PRIMARY KEY, file_id uuid NOT NULL UNIQUE REFERENCES file_attachments,
  status text NOT NULL CHECK (status IN ('open','verified'))
);
CREATE TABLE upload_parts (
  upload_id uuid REFERENCES file_uploads, part_no integer CHECK (part_no >= 0),
  byte_length bigint NOT NULL CHECK (byte_length > 0), sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  object_key text NOT NULL UNIQUE, PRIMARY KEY (upload_id, part_no)
);
CREATE TABLE backup_runs (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations,
  verified_at timestamptz NOT NULL, manifest_hash bytea NOT NULL CHECK (octet_length(manifest_hash) = 32)
);
CREATE TABLE backup_files (
  backup_id uuid REFERENCES backup_runs, file_id uuid REFERENCES file_attachments, PRIMARY KEY (backup_id, file_id)
);
CREATE TABLE private_device_backups (
  id uuid PRIMARY KEY, employee_id uuid NOT NULL REFERENCES employees, device_id uuid NOT NULL REFERENCES devices,
  object_key text NOT NULL UNIQUE, manifest_hash bytea NOT NULL CHECK (octet_length(manifest_hash) = 32),
  accepted_at timestamptz NOT NULL, verified_at timestamptz
);
CREATE TABLE sync_streams (
  org_id uuid REFERENCES organizations, stream text CHECK (stream IN ('critical','regular')),
  epoch uuid NOT NULL, last_sequence bigint NOT NULL CHECK (last_sequence >= 0), PRIMARY KEY (org_id, stream)
);
CREATE TABLE server_changes (
  org_id uuid, stream text, sequence bigint CHECK (sequence > 0), changes jsonb NOT NULL,
  PRIMARY KEY (org_id, stream, sequence), FOREIGN KEY (org_id, stream) REFERENCES sync_streams
);
CREATE TABLE device_sync_state (
  device_id uuid REFERENCES devices, employee_id uuid REFERENCES employees, stream text CHECK (stream IN ('critical','regular')),
  scope_revision bigint NOT NULL, epoch uuid NOT NULL, sequence bigint NOT NULL CHECK (sequence >= 0),
  PRIMARY KEY (device_id, employee_id, stream)
);

-- Current order pointer is constrained to one of the order's own versions.
ALTER TABLE production_orders ADD COLUMN current_version_id uuid;
ALTER TABLE production_orders ADD FOREIGN KEY (id, current_version_id)
  REFERENCES production_order_versions (order_id, id);
-- Creation fills the pointer in the same transaction as the initial version.
CREATE TABLE order_decisions (
  event_id uuid PRIMARY KEY REFERENCES server_events, order_id uuid NOT NULL REFERENCES production_orders,
  version_id uuid NOT NULL, action text NOT NULL CHECK (action IN ('approve','force_approve','complete')),
  reason text NOT NULL, result_summary jsonb,
  FOREIGN KEY (order_id, version_id) REFERENCES production_order_versions (order_id, id)
);
CREATE TABLE operation_requirement_transitions (
  event_id uuid PRIMARY KEY REFERENCES server_events, operation_id uuid NOT NULL REFERENCES operations,
  previous_version_id uuid NOT NULL REFERENCES production_order_versions,
  next_version_id uuid REFERENCES production_order_versions, completed_part jsonb,
  action text NOT NULL CHECK (action IN ('continue_cycle','stop','revise')), reason text NOT NULL,
  CHECK ((action = 'revise') = (next_version_id IS NOT NULL)), CHECK (previous_version_id <> next_version_id)
);
CREATE TABLE lot_inbounds (
  event_id uuid PRIMARY KEY REFERENCES server_events, lot_id uuid NOT NULL REFERENCES lots,
  source_position_id uuid NOT NULL REFERENCES stock_positions, supplier text NOT NULL,
  manufactured_on date, arrived_at timestamptz NOT NULL, input_check_required boolean NOT NULL
);
CREATE TABLE lot_expiry_decisions (
  event_id uuid PRIMARY KEY REFERENCES server_events, lot_id uuid NOT NULL REFERENCES lots,
  quality_decision_id uuid NOT NULL REFERENCES quality_decisions, effective_until timestamptz NOT NULL
);
CREATE TABLE handling_unit_contents (
  handling_unit_id uuid REFERENCES handling_units, object_id uuid REFERENCES operation_objects,
  quantity integer NOT NULL CHECK (quantity > 0), event_id uuid NOT NULL REFERENCES server_events,
  PRIMARY KEY (handling_unit_id, object_id)
);
-- Physical CONTENT projection changes retain the original packaging/issue facts in server_events.
CREATE TABLE command_idempotency (
  org_id uuid REFERENCES organizations, actor_scope text NOT NULL, operation text NOT NULL, request_id uuid,
  request_fingerprint bytea NOT NULL CHECK (octet_length(request_fingerprint) = 32),
  status_code integer NOT NULL CHECK (status_code BETWEEN 200 AND 599),
  response jsonb, event_id uuid REFERENCES server_events,
  PRIMARY KEY (org_id, actor_scope, operation, request_id)
);
