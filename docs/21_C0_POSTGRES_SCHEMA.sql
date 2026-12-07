-- C0: ПРОЕКТ — НА ТЕХНИЧЕСКОЙ ПРИЁМКЕ. PostgreSQL 15+.
-- Выполнять только в чистой временной базе для проверки DDL.
-- UUID выдаёт клиент или сервис до записи. Количества в базовой единице items.
-- org_id входит во внешние ключи между записями организации.
-- Сервер дополнительно проверяет область доступа, состояние и бизнес-переходы.
-- История принадлежит владельцу схемы; runtime для неё получает SELECT/INSERT.
-- Текущие статусы и счётчики ниже — проекции; см. docs/20 и docs/23.
-- PostgreSQL numeric допускает NaN и бесконечности без явного ограничения.
CREATE DOMAIN finite_quantity AS numeric
  CHECK (VALUE > '-Infinity'::numeric AND VALUE < 'Infinity'::numeric);

CREATE TABLE organizations (
  id uuid PRIMARY KEY, name text NOT NULL
);
CREATE TABLE workshops (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, code text NOT NULL,
  UNIQUE (org_id, code),
  UNIQUE (org_id, id)
);
CREATE TABLE employees (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, login text NOT NULL, name text NOT NULL,
  role text NOT NULL CHECK (role IN ('chief','technologist','supervisor','operator','warehouse','qa')),
  password_hash text NOT NULL CHECK (password_hash LIKE '$argon2id$%'), must_change_password boolean NOT NULL,
  blocked_at timestamptz, UNIQUE (org_id, login),
  UNIQUE (org_id, id)
);
CREATE UNIQUE INDEX single_active_chief ON employees (org_id) WHERE role = 'chief' AND blocked_at IS NULL;
CREATE TABLE employee_workshops (
  org_id uuid NOT NULL REFERENCES organizations,
  employee_id uuid, workshop_id uuid, PRIMARY KEY (employee_id, workshop_id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, workshop_id) REFERENCES workshops (org_id, id)
);
CREATE TABLE crews (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, workshop_id uuid NOT NULL, name text NOT NULL,
  FOREIGN KEY (org_id, workshop_id) REFERENCES workshops (org_id, id),
  UNIQUE (org_id, id)
);
CREATE TABLE crew_members (
  org_id uuid NOT NULL REFERENCES organizations,
  crew_id uuid, employee_id uuid, PRIMARY KEY (crew_id, employee_id),
  FOREIGN KEY (org_id, crew_id) REFERENCES crews (org_id, id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id)
);
CREATE TABLE devices (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, public_key bytea NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('pending','approved','revoked')), approval_epoch bigint NOT NULL CHECK (approval_epoch >= 0),
  UNIQUE (org_id, id)
);
CREATE TABLE sessions (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, employee_id uuid NOT NULL, device_id uuid,
  token_hash bytea UNIQUE NOT NULL, expires_at timestamptz NOT NULL, revoked_at timestamptz,
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
);
CREATE INDEX sessions_employee ON sessions (employee_id) WHERE revoked_at IS NULL;
CREATE TABLE offline_permits (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, employee_id uuid NOT NULL, device_id uuid NOT NULL,
  approval_epoch bigint NOT NULL, issued_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  key_id text NOT NULL, claims jsonb NOT NULL,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '24 hours'),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
);
CREATE TABLE security_audit (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, actor_id uuid,
  employee_id uuid, device_id uuid, action text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(), reason text, detail jsonb NOT NULL,
  FOREIGN KEY (org_id, actor_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
);

CREATE TABLE server_events (
  event_id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations,
  author_id uuid NOT NULL, device_id uuid,
  event_type text NOT NULL, physical_action_id uuid, occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  envelope_version integer NOT NULL CHECK (envelope_version > 0),
  original bytea NOT NULL, content_hash bytea NOT NULL CHECK (octet_length(content_hash) = 32),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, physical_action_id, event_id)
);
CREATE INDEX events_author_time ON server_events (author_id, received_at);
CREATE TABLE event_processing (
  org_id uuid NOT NULL REFERENCES organizations,
  event_id uuid, revision bigint CHECK (revision > 0),
  status text NOT NULL CHECK (status IN ('received','waiting_dependency','waiting_file','applied','rejected','conflict')),
  reason_code text, canonical_event_id uuid, actor_id uuid,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (event_id, revision),
  CHECK (status IN ('received','applied') OR reason_code IS NOT NULL),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, canonical_event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, actor_id) REFERENCES employees (org_id, id)
);
CREATE TABLE event_dependencies (
  org_id uuid NOT NULL REFERENCES organizations,
  event_id uuid, required_event_id uuid,
  PRIMARY KEY (event_id, required_event_id), CHECK (event_id <> required_event_id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id)
);
-- A prerequisite can be missing when the event arrives; resolve it only in this organization.
CREATE INDEX dependency_waiters ON event_dependencies (org_id, required_event_id);
-- Only the transaction applying an effect inserts a physical_actions row.
-- Waiting and duplicate originals stay in server_events without claiming the key.
CREATE TABLE physical_actions (
  org_id uuid REFERENCES organizations, physical_action_id uuid,
  applied_by_event_id uuid NOT NULL UNIQUE,
  action_hash bytea NOT NULL CHECK (octet_length(action_hash) = 32),
  PRIMARY KEY (org_id, physical_action_id),
  FOREIGN KEY (org_id, physical_action_id, applied_by_event_id) REFERENCES server_events (org_id, physical_action_id, event_id),
  UNIQUE (org_id, applied_by_event_id),
  UNIQUE (org_id, physical_action_id, applied_by_event_id)
);

CREATE TABLE tech_cards (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, code text NOT NULL, UNIQUE (org_id, code),
  UNIQUE (org_id, id)
);
CREATE TABLE tech_card_versions (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, card_id uuid NOT NULL, version integer NOT NULL CHECK (version > 0),
  base_version_id uuid, author_id uuid NOT NULL,
  at timestamptz NOT NULL, reason text NOT NULL, requirements jsonb NOT NULL, UNIQUE (card_id, version),
  FOREIGN KEY (org_id, card_id) REFERENCES tech_cards (org_id, id),
  FOREIGN KEY (org_id, card_id, base_version_id) REFERENCES tech_card_versions (org_id, card_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, card_id, id),
  UNIQUE (org_id, id)
);
-- Each draft edit appends a version. Published and withdrawal decisions have their own audit trail.
CREATE TABLE tech_card_version_decisions (
  org_id uuid NOT NULL REFERENCES organizations,
  event_id uuid PRIMARY KEY, version_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('published','withdrawn')),
  severity text CHECK (severity IN ('critical','noncritical')), reason text NOT NULL,
  UNIQUE (version_id, status), CHECK (status <> 'withdrawn' OR severity IS NOT NULL),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, version_id) REFERENCES tech_card_versions (org_id, id)
);
CREATE TABLE production_order_drafts (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, owner_id uuid NOT NULL, revision bigint NOT NULL CHECK (revision > 0),
  spec jsonb NOT NULL, updated_at timestamptz NOT NULL,
  FOREIGN KEY (org_id, owner_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, id), UNIQUE (org_id, owner_id, id)
);
CREATE TABLE production_orders (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, number text NOT NULL, priority integer NOT NULL,
  status text NOT NULL CHECK (status IN ('submitted','returned','approved','active','completed')),
  created_by uuid NOT NULL, copied_from_id uuid, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  draft_id uuid UNIQUE, draft_revision integer CHECK (draft_revision > 0),
  CHECK ((draft_id IS NULL) = (draft_revision IS NULL)), UNIQUE (org_id, number),
  FOREIGN KEY (org_id, created_by, draft_id) REFERENCES production_order_drafts (org_id, owner_id, id),
  FOREIGN KEY (org_id, created_by) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, copied_from_id) REFERENCES production_orders (org_id, id),
  UNIQUE (org_id, id)
);
CREATE TABLE production_order_versions (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, order_id uuid NOT NULL, version integer NOT NULL CHECK (version > 0),
  base_version_id uuid, tech_card_version_id uuid, card_draft_version_id uuid,
  author_id uuid NOT NULL, at timestamptz NOT NULL, reason text NOT NULL,
  requirements jsonb NOT NULL, planned_result jsonb NOT NULL, route_plan jsonb,
  proposed_items jsonb, proposal boolean NOT NULL DEFAULT false, UNIQUE (order_id, version),
  FOREIGN KEY (org_id, order_id) REFERENCES production_orders (org_id, id),
  FOREIGN KEY (org_id, order_id, base_version_id) REFERENCES production_order_versions (org_id, order_id, id),
  FOREIGN KEY (org_id, tech_card_version_id) REFERENCES tech_card_versions (org_id, id),
  FOREIGN KEY (org_id, card_draft_version_id) REFERENCES tech_card_versions (org_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, order_id, id)
);
CREATE TABLE document_proposals (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, event_id uuid NOT NULL UNIQUE,
  base_order_version_id uuid, base_card_version_id uuid,
  proposed jsonb NOT NULL, CHECK (num_nonnulls(base_order_version_id, base_card_version_id) = 1),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, base_order_version_id) REFERENCES production_order_versions (org_id, id),
  FOREIGN KEY (org_id, base_card_version_id) REFERENCES tech_card_versions (org_id, id)
);
CREATE TABLE operations (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, order_id uuid NOT NULL, workshop_id uuid NOT NULL,
  order_version_id uuid NOT NULL, stage text NOT NULL, status text NOT NULL
    CHECK (status IN ('planned','active','stopped','closed')),
  critical boolean NOT NULL, queue_rank integer,
  FOREIGN KEY (org_id, order_id, order_version_id) REFERENCES production_order_versions (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES production_orders (org_id, id),
  FOREIGN KEY (org_id, workshop_id) REFERENCES workshops (org_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, order_id, id)
);
ALTER TABLE operations ADD UNIQUE (org_id, order_id, order_version_id, id);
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
CREATE INDEX ops_workshop_status ON operations (workshop_id, status, queue_rank);
CREATE INDEX ops_order_status ON operations (order_id, status);
CREATE TABLE operation_dependencies (
  org_id uuid NOT NULL REFERENCES organizations,
  order_id uuid, predecessor_id uuid, successor_id uuid,
  PRIMARY KEY (order_id, predecessor_id, successor_id),
  FOREIGN KEY (org_id, order_id, predecessor_id) REFERENCES operations (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id, successor_id) REFERENCES operations (org_id, order_id, id),
  CHECK (predecessor_id <> successor_id),
  FOREIGN KEY (org_id, order_id) REFERENCES production_orders (org_id, id)
);
CREATE INDEX operation_predecessors ON operation_dependencies (order_id, successor_id);
CREATE TABLE operation_assignments (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, operation_id uuid NOT NULL, employee_id uuid,
  crew_id uuid, responsible_id uuid,
  assigned_by_event uuid NOT NULL, ended_by_event uuid,
  CHECK (num_nonnulls(employee_id, crew_id) = 1),
  FOREIGN KEY (org_id, operation_id) REFERENCES operations (org_id, id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, crew_id) REFERENCES crews (org_id, id),
  FOREIGN KEY (org_id, responsible_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, assigned_by_event) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, ended_by_event) REFERENCES server_events (org_id, event_id)
);
CREATE INDEX active_assignments ON operation_assignments (operation_id) WHERE ended_by_event IS NULL;
CREATE TABLE operation_version_acknowledgements (
  org_id uuid NOT NULL REFERENCES organizations,
  operation_id uuid, employee_id uuid, version_id uuid,
  event_id uuid NOT NULL UNIQUE, PRIMARY KEY (operation_id, employee_id, version_id),
  FOREIGN KEY (org_id, operation_id) REFERENCES operations (org_id, id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, version_id) REFERENCES production_order_versions (org_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id)
);
CREATE TABLE start_authorizations (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, event_id uuid NOT NULL UNIQUE, operation_id uuid NOT NULL,
  order_version_id uuid NOT NULL, employee_id uuid NOT NULL,
  device_id uuid, max_quantity finite_quantity NOT NULL CHECK (max_quantity > 0), unit text NOT NULL,
  authorized_at timestamptz NOT NULL,
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, operation_id) REFERENCES operations (org_id, id),
  FOREIGN KEY (org_id, order_version_id) REFERENCES production_order_versions (org_id, id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id),
  UNIQUE (org_id, operation_id, id)
);

CREATE TABLE items (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, sku text NOT NULL, name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('raw','material','intermediate','finished')), unit text NOT NULL,
  draft_id uuid, proposed_order_id uuid,
  published_at timestamptz, UNIQUE (org_id, sku),
  CHECK (published_at IS NOT NULL OR num_nonnulls(draft_id, proposed_order_id) = 1),
  FOREIGN KEY (org_id, draft_id) REFERENCES production_order_drafts (org_id, id),
  FOREIGN KEY (org_id, proposed_order_id) REFERENCES production_orders (org_id, id),
  UNIQUE (org_id, id)
);
CREATE TABLE lots (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, item_id uuid NOT NULL, number text NOT NULL, manufacturer text,
  supplier_lot text, operation_id uuid, created_event_id uuid NOT NULL,
  original_expires_at timestamptz, attributes jsonb NOT NULL, UNIQUE (item_id, number),
  FOREIGN KEY (org_id, item_id) REFERENCES items (org_id, id),
  FOREIGN KEY (org_id, operation_id) REFERENCES operations (org_id, id),
  FOREIGN KEY (org_id, created_event_id) REFERENCES server_events (org_id, event_id),
  UNIQUE (org_id, id)
);
CREATE TABLE handling_units (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, lot_id uuid NOT NULL,
  code text NOT NULL, kind text NOT NULL, indivisible boolean NOT NULL, grade text,
  UNIQUE (org_id, code),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, lot_id, id)
);
CREATE TABLE locations (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, workshop_id uuid NOT NULL, parent_id uuid,
  code text NOT NULL, UNIQUE (workshop_id, code), CHECK (parent_id <> id),
  FOREIGN KEY (org_id, workshop_id) REFERENCES workshops (org_id, id),
  FOREIGN KEY (org_id, parent_id) REFERENCES locations (org_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, workshop_id, id)
);
-- Historical data from migration 016. The application uses locations.workshop_id.
CREATE TABLE workshop_rooms (
  org_id uuid NOT NULL,
  workshop_id uuid NOT NULL,
  location_id uuid NOT NULL,
  PRIMARY KEY (org_id, workshop_id),
  FOREIGN KEY (org_id, workshop_id, location_id) REFERENCES locations (org_id, workshop_id, id)
);
CREATE TABLE stock_positions (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, lot_id uuid NOT NULL, handling_unit_id uuid, location_id uuid NOT NULL,
  physical_quantity finite_quantity NOT NULL CHECK (physical_quantity >= 0),
  quality_state text NOT NULL CHECK (quality_state IN ('unknown','eligible','restricted')),
  revision bigint NOT NULL CHECK (revision > 0),
  FOREIGN KEY (org_id, lot_id, handling_unit_id) REFERENCES handling_units (org_id, lot_id, id),
  UNIQUE NULLS NOT DISTINCT (lot_id, handling_unit_id, location_id),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, location_id) REFERENCES locations (org_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, lot_id, id),
  UNIQUE (org_id, lot_id, location_id, id)
);
CREATE INDEX positions_location ON stock_positions (location_id);
CREATE TABLE reservations (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, position_id uuid NOT NULL, operation_id uuid NOT NULL,
  authorization_id uuid NOT NULL, quantity finite_quantity NOT NULL CHECK (quantity > 0),
  remaining finite_quantity NOT NULL CHECK (remaining >= 0 AND remaining <= quantity),
  status text NOT NULL CHECK (status IN ('active','consumed','released')), CHECK ((status = 'active') = (remaining > 0)),
  FOREIGN KEY (org_id, position_id) REFERENCES stock_positions (org_id, id),
  FOREIGN KEY (org_id, operation_id) REFERENCES operations (org_id, id),
  FOREIGN KEY (org_id, operation_id, authorization_id) REFERENCES start_authorizations (org_id, operation_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, position_id, id)
);
CREATE INDEX reservation_position ON reservations (position_id, status);
-- The canonical applied event owns all deterministic, numbered movement lines.
CREATE TABLE stock_movements (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, event_id uuid NOT NULL, line integer NOT NULL CHECK (line > 0),
  position_id uuid NOT NULL, reservation_id uuid,
  kind text NOT NULL CHECK (kind IN ('inbound','issue','consumption','return','dispatch','receipt','writeoff','adjustment','output')),
  delta finite_quantity NOT NULL CHECK (delta <> 0), UNIQUE (event_id, line),
  CHECK (kind NOT IN ('inbound','receipt','output') OR delta > 0),
  CHECK (kind NOT IN ('consumption','dispatch','writeoff') OR delta < 0),
  FOREIGN KEY (org_id, event_id) REFERENCES physical_actions (org_id, applied_by_event_id),
  FOREIGN KEY (org_id, position_id) REFERENCES stock_positions (org_id, id),
  FOREIGN KEY (org_id, position_id, reservation_id) REFERENCES reservations (org_id, position_id, id),
  UNIQUE (org_id, id)
);
CREATE INDEX movements_position ON stock_movements (position_id);
CREATE TABLE transfers (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, number text NOT NULL,
  dispatch_event_id uuid NOT NULL UNIQUE, source_position_id uuid NOT NULL,
  destination_id uuid NOT NULL, lot_id uuid NOT NULL, sent_quantity finite_quantity NOT NULL CHECK (sent_quantity > 0),
  UNIQUE (org_id, number),
  FOREIGN KEY (org_id, id, dispatch_event_id) REFERENCES physical_actions (org_id, physical_action_id, applied_by_event_id),
  FOREIGN KEY (org_id, lot_id, source_position_id) REFERENCES stock_positions (org_id, lot_id, id),
  FOREIGN KEY (org_id, destination_id) REFERENCES locations (org_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, id, lot_id, destination_id)
);
CREATE TABLE transfer_receipts (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, transfer_id uuid NOT NULL, event_id uuid NOT NULL UNIQUE,
  position_id uuid NOT NULL, lot_id uuid NOT NULL, destination_id uuid NOT NULL, quantity finite_quantity NOT NULL CHECK (quantity > 0),
  damaged_quantity finite_quantity NOT NULL CHECK (damaged_quantity >= 0 AND damaged_quantity <= quantity),
  CHECK (id <> transfer_id),
  FOREIGN KEY (org_id, transfer_id, lot_id, destination_id) REFERENCES transfers (org_id, id, lot_id, destination_id),
  FOREIGN KEY (org_id, id, event_id) REFERENCES physical_actions (org_id, physical_action_id, applied_by_event_id),
  FOREIGN KEY (org_id, lot_id, destination_id, position_id) REFERENCES stock_positions (org_id, lot_id, location_id, id)
);
CREATE INDEX receipts_transfer ON transfer_receipts (transfer_id);
CREATE TABLE transfer_discrepancies (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, transfer_id uuid NOT NULL, event_id uuid NOT NULL,
  previous_id uuid, unresolved_quantity finite_quantity NOT NULL CHECK (unresolved_quantity >= 0),
  reason text NOT NULL,
  FOREIGN KEY (org_id, transfer_id) REFERENCES transfers (org_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, transfer_id, previous_id) REFERENCES transfer_discrepancies (org_id, transfer_id, id),
  UNIQUE (org_id, transfer_id, id)
);
CREATE TABLE lot_genealogy (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, source_lot_id uuid NOT NULL, result_lot_id uuid NOT NULL,
  operation_id uuid NOT NULL, movement_id uuid NOT NULL,
  result_event_id uuid NOT NULL, used_quantity finite_quantity NOT NULL CHECK (used_quantity > 0),
  CHECK (source_lot_id <> result_lot_id), UNIQUE (movement_id, result_lot_id),
  FOREIGN KEY (org_id, source_lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, result_lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, operation_id) REFERENCES operations (org_id, id),
  FOREIGN KEY (org_id, movement_id) REFERENCES stock_movements (org_id, id),
  FOREIGN KEY (org_id, result_event_id) REFERENCES server_events (org_id, event_id)
);
CREATE INDEX genealogy_source ON lot_genealogy (source_lot_id);
CREATE INDEX genealogy_result ON lot_genealogy (result_lot_id);
CREATE TABLE operation_objects (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, operation_id uuid NOT NULL, lot_id uuid,
  code text NOT NULL, kind text NOT NULL CHECK (kind IN ('individual','batch_group')),
  quantity integer NOT NULL CHECK (quantity > 0), event_id uuid NOT NULL,
  UNIQUE (operation_id, code), CHECK (kind <> 'individual' OR quantity = 1),
  FOREIGN KEY (org_id, operation_id) REFERENCES operations (org_id, id),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  UNIQUE (org_id, id)
);

CREATE TABLE measurements (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, event_id uuid NOT NULL, operation_id uuid NOT NULL,
  order_version_id uuid NOT NULL, lot_id uuid,
  object_id uuid, parameter text NOT NULL, sample_context jsonb NOT NULL,
  original_value jsonb NOT NULL, unit text,
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, operation_id) REFERENCES operations (org_id, id),
  FOREIGN KEY (org_id, order_version_id) REFERENCES production_order_versions (org_id, id),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, object_id) REFERENCES operation_objects (org_id, id),
  UNIQUE (org_id, id)
);
CREATE INDEX measurement_operation ON measurements (operation_id);
CREATE TABLE measurement_corrections (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, measurement_id uuid NOT NULL, event_id uuid NOT NULL,
  previous_id uuid, permission_event_id uuid,
  old_value jsonb NOT NULL, new_value jsonb NOT NULL, reason text NOT NULL,
  FOREIGN KEY (org_id, measurement_id) REFERENCES measurements (org_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, measurement_id, previous_id) REFERENCES measurement_corrections (org_id, measurement_id, id),
  FOREIGN KEY (org_id, permission_event_id) REFERENCES server_events (org_id, event_id),
  UNIQUE (org_id, measurement_id, id)
);
-- Independent approved requirements for input inspection, even with no order or card.
CREATE TABLE incoming_quality_versions (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, item_id uuid NOT NULL, author_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0), effective_at timestamptz NOT NULL,
  required boolean NOT NULL, program_reference text, reason text NOT NULL,
  CHECK (required = (program_reference IS NOT NULL)),
  FOREIGN KEY (org_id, item_id) REFERENCES items (org_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, id), UNIQUE (org_id, item_id, id), UNIQUE (org_id, item_id, revision),
  UNIQUE (org_id, item_id, effective_at)
);
CREATE TABLE quality_criteria (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, order_version_id uuid, card_version_id uuid, incoming_version_id uuid,
  code text NOT NULL, criterion jsonb NOT NULL, CHECK (num_nonnulls(order_version_id, card_version_id, incoming_version_id) = 1),
  UNIQUE NULLS NOT DISTINCT (order_version_id, card_version_id, incoming_version_id, code),
  FOREIGN KEY (org_id, incoming_version_id) REFERENCES incoming_quality_versions (org_id, id),
  FOREIGN KEY (org_id, order_version_id) REFERENCES production_order_versions (org_id, id),
  FOREIGN KEY (org_id, card_version_id) REFERENCES tech_card_versions (org_id, id),
  UNIQUE (org_id, id)
);
CREATE TABLE quality_program_versions (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, previous_id uuid,
  authored_event_id uuid NOT NULL UNIQUE, approved_event_id uuid UNIQUE,
  mode text NOT NULL CHECK (mode IN ('all','sample')), specification jsonb NOT NULL, justification text NOT NULL,
  FOREIGN KEY (org_id, previous_id) REFERENCES quality_program_versions (org_id, id),
  FOREIGN KEY (org_id, authored_event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, approved_event_id) REFERENCES server_events (org_id, event_id),
  UNIQUE (org_id, id)
);
CREATE TABLE quality_checks (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, event_id uuid NOT NULL, lot_id uuid NOT NULL,
  measurement_id uuid, criterion_id uuid NOT NULL,
  program_version_id uuid, result text NOT NULL CHECK (result IN ('pass','fail')),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, measurement_id) REFERENCES measurements (org_id, id),
  FOREIGN KEY (org_id, criterion_id) REFERENCES quality_criteria (org_id, id),
  FOREIGN KEY (org_id, program_version_id) REFERENCES quality_program_versions (org_id, id),
  UNIQUE (org_id, id)
);
CREATE TABLE quality_reports (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, event_id uuid NOT NULL UNIQUE, lot_id uuid NOT NULL,
  previous_id uuid, report jsonb NOT NULL,
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, lot_id, previous_id) REFERENCES quality_reports (org_id, lot_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, lot_id, id)
);
CREATE TABLE quality_report_checks (
  org_id uuid NOT NULL REFERENCES organizations,
  report_id uuid, check_id uuid, PRIMARY KEY (report_id, check_id),
  FOREIGN KEY (org_id, report_id) REFERENCES quality_reports (org_id, id),
  FOREIGN KEY (org_id, check_id) REFERENCES quality_checks (org_id, id)
);
CREATE TABLE quality_decisions (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, event_id uuid NOT NULL UNIQUE, lot_id uuid NOT NULL,
  report_id uuid, previous_id uuid,
  kind text NOT NULL CHECK (kind IN ('admit','reject','rework','retest','writeoff','final_release')), reason text NOT NULL,
  CHECK (kind <> 'final_release' OR report_id IS NOT NULL),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, lot_id, report_id) REFERENCES quality_reports (org_id, lot_id, id),
  FOREIGN KEY (org_id, lot_id, previous_id) REFERENCES quality_decisions (org_id, lot_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, lot_id, id)
);
CREATE TABLE quality_holds (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, position_id uuid NOT NULL, event_id uuid NOT NULL,
  quantity finite_quantity NOT NULL CHECK (quantity > 0), reason text NOT NULL,
  FOREIGN KEY (org_id, position_id) REFERENCES stock_positions (org_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  UNIQUE (org_id, id)
);
CREATE TABLE quality_hold_releases (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, hold_id uuid NOT NULL, decision_id uuid NOT NULL,
  quantity finite_quantity NOT NULL CHECK (quantity > 0), UNIQUE (hold_id, decision_id),
  FOREIGN KEY (org_id, hold_id) REFERENCES quality_holds (org_id, id),
  FOREIGN KEY (org_id, decision_id) REFERENCES quality_decisions (org_id, id)
);

CREATE TABLE sync_conflicts (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, event_id uuid NOT NULL, other_event_id uuid,
  parent_id uuid, reason_code text NOT NULL, evidence jsonb NOT NULL,
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, other_event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, parent_id) REFERENCES sync_conflicts (org_id, id),
  UNIQUE (org_id, id)
);
CREATE TABLE event_variants (
  org_id uuid NOT NULL REFERENCES organizations,
  conflict_id uuid PRIMARY KEY, author_id uuid NOT NULL,
  device_id uuid, original bytea NOT NULL, received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  content_hash bytea NOT NULL CHECK (octet_length(content_hash) = 32),
  FOREIGN KEY (org_id, conflict_id) REFERENCES sync_conflicts (org_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
);
CREATE TABLE conflict_reviews (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, conflict_id uuid NOT NULL, event_id uuid NOT NULL,
  evidence jsonb NOT NULL, conclusion text, accounting_only boolean, adjustment_proposal jsonb,
  FOREIGN KEY (org_id, conflict_id) REFERENCES sync_conflicts (org_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id)
);
CREATE TABLE stock_slices (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, position_id uuid NOT NULL, quantity finite_quantity NOT NULL CHECK (quantity > 0),
  FOREIGN KEY (org_id, position_id) REFERENCES stock_positions (org_id, id),
  UNIQUE (org_id, id)
);
CREATE INDEX slices_position ON stock_slices (position_id);
-- Each slice is counted once, including when several blocking reasons overlap.
CREATE TABLE stock_slice_blocks (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, slice_id uuid NOT NULL, reservation_id uuid,
  hold_id uuid, conflict_id uuid,
  CHECK (num_nonnulls(reservation_id, hold_id, conflict_id) = 1),
  UNIQUE NULLS NOT DISTINCT (slice_id, reservation_id, hold_id, conflict_id),
  FOREIGN KEY (org_id, slice_id) REFERENCES stock_slices (org_id, id),
  FOREIGN KEY (org_id, reservation_id) REFERENCES reservations (org_id, id),
  FOREIGN KEY (org_id, hold_id) REFERENCES quality_holds (org_id, id),
  FOREIGN KEY (org_id, conflict_id) REFERENCES sync_conflicts (org_id, id)
);

CREATE TABLE file_attachments (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, author_id uuid NOT NULL,
  byte_length bigint NOT NULL CHECK (byte_length >= 0), sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  media_type text NOT NULL, object_key text UNIQUE, verified_at timestamptz,
  CHECK ((object_key IS NULL) = (verified_at IS NULL)),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, id)
);
-- The intake transaction can create unverified file metadata from the envelope.
CREATE TABLE event_files (
  org_id uuid NOT NULL REFERENCES organizations,
  event_id uuid, file_id uuid,
  required boolean NOT NULL, PRIMARY KEY (event_id, file_id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, file_id) REFERENCES file_attachments (org_id, id)
);
CREATE INDEX event_file_waiters ON event_files (file_id) WHERE required;
CREATE TABLE file_uploads (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, file_id uuid NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('open','verified')),
  FOREIGN KEY (org_id, file_id) REFERENCES file_attachments (org_id, id),
  UNIQUE (org_id, id)
);
CREATE TABLE upload_parts (
  org_id uuid NOT NULL REFERENCES organizations,
  upload_id uuid, part_no integer CHECK (part_no >= 0),
  byte_length bigint NOT NULL CHECK (byte_length > 0), sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  object_key text NOT NULL UNIQUE, PRIMARY KEY (upload_id, part_no),
  FOREIGN KEY (org_id, upload_id) REFERENCES file_uploads (org_id, id)
);
CREATE TABLE backup_runs (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations,
  verified_at timestamptz NOT NULL, manifest_hash bytea NOT NULL CHECK (octet_length(manifest_hash) = 32),
  UNIQUE (org_id, id)
);
CREATE TABLE backup_files (
  org_id uuid NOT NULL REFERENCES organizations,
  backup_id uuid, file_id uuid, PRIMARY KEY (backup_id, file_id),
  FOREIGN KEY (org_id, backup_id) REFERENCES backup_runs (org_id, id),
  FOREIGN KEY (org_id, file_id) REFERENCES file_attachments (org_id, id)
);
CREATE TABLE private_device_backups (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, employee_id uuid NOT NULL, device_id uuid NOT NULL,
  object_key text NOT NULL UNIQUE, manifest_hash bytea NOT NULL CHECK (octet_length(manifest_hash) = 32),
  accepted_at timestamptz NOT NULL, verified_at timestamptz,
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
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
  org_id uuid NOT NULL REFERENCES organizations,
  device_id uuid, employee_id uuid, stream text CHECK (stream IN ('critical','regular')),
  scope_revision bigint NOT NULL, epoch uuid NOT NULL, sequence bigint NOT NULL CHECK (sequence >= 0),
  PRIMARY KEY (device_id, employee_id, stream),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id)
);

-- C2.1.5 uses runtime migration 008. Active operations and completion remain project contracts.
ALTER TABLE production_orders ADD COLUMN current_version_id uuid;
ALTER TABLE production_orders ADD COLUMN approved_version_id uuid;
ALTER TABLE production_orders ADD FOREIGN KEY (org_id, id, current_version_id)
  REFERENCES production_order_versions (org_id, order_id, id);
ALTER TABLE production_orders ADD FOREIGN KEY (org_id, id, approved_version_id)
  REFERENCES production_order_versions (org_id, order_id, id);
CREATE TABLE order_decisions (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, event_id uuid UNIQUE, order_id uuid NOT NULL,
  version_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('submit','approve','force_approve','return','resubmit',
    'continue_after_withdrawal','pause_after_withdrawal','complete')),
  author_id uuid NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text NOT NULL CHECK (btrim(reason) <> ''), result_summary jsonb,
  FOREIGN KEY (org_id, order_id, version_id) REFERENCES production_order_versions (org_id, order_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  UNIQUE (version_id, action)
);
CREATE UNIQUE INDEX order_single_approval ON order_decisions (version_id) WHERE action IN ('approve','force_approve');
CREATE UNIQUE INDEX order_single_withdrawal_decision ON order_decisions (version_id)
  WHERE action IN ('continue_after_withdrawal','pause_after_withdrawal');
CREATE TABLE operation_requirement_transitions (
  org_id uuid NOT NULL REFERENCES organizations,
  event_id uuid PRIMARY KEY, operation_id uuid NOT NULL,
  previous_version_id uuid NOT NULL,
  next_version_id uuid, completed_part jsonb,
  action text NOT NULL CHECK (action IN ('continue_cycle','stop','revise')), reason text NOT NULL,
  CHECK ((action = 'revise') = (next_version_id IS NOT NULL)), CHECK (previous_version_id <> next_version_id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, operation_id) REFERENCES operations (org_id, id),
  FOREIGN KEY (org_id, previous_version_id) REFERENCES production_order_versions (org_id, id),
  FOREIGN KEY (org_id, next_version_id) REFERENCES production_order_versions (org_id, id)
);
CREATE TABLE lot_inbounds (
  org_id uuid NOT NULL REFERENCES organizations,
  event_id uuid PRIMARY KEY, lot_id uuid NOT NULL,
  source_position_id uuid NOT NULL, supplier text NOT NULL,
  manufactured_on date, arrived_at timestamptz NOT NULL, input_check_required boolean,
  incoming_version_id uuid, supplier_characteristics jsonb,
  incoming_status text NOT NULL DEFAULT 'ordinary' CHECK (incoming_status IN ('ordinary','required','review','legacy')),
  CHECK (incoming_status <> 'required' OR (input_check_required IS TRUE AND incoming_version_id IS NOT NULL)),
  CHECK (incoming_status <> 'review' OR input_check_required IS NULL),
  UNIQUE (org_id, event_id),
  FOREIGN KEY (org_id, incoming_version_id) REFERENCES incoming_quality_versions (org_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, lot_id, source_position_id) REFERENCES stock_positions (org_id, lot_id, id)
);
CREATE TABLE incoming_quality_reviews (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, inbound_event_id uuid NOT NULL,
  author_id uuid NOT NULL, version_id uuid, confirmed_arrived_at timestamptz, reason text NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (org_id, inbound_event_id) REFERENCES lot_inbounds (org_id, event_id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, version_id) REFERENCES incoming_quality_versions (org_id, id),
  UNIQUE (inbound_event_id)
);
CREATE TABLE incoming_quality_assignments (
  org_id uuid NOT NULL REFERENCES organizations,
  id uuid PRIMARY KEY, lot_id uuid NOT NULL, version_id uuid NOT NULL, author_id uuid NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(), reason text NOT NULL,
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, version_id) REFERENCES incoming_quality_versions (org_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id)
);
CREATE TABLE lot_expiry_decisions (
  org_id uuid NOT NULL REFERENCES organizations,
  event_id uuid PRIMARY KEY, lot_id uuid NOT NULL,
  quality_decision_id uuid NOT NULL, effective_until timestamptz NOT NULL,
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, lot_id, quality_decision_id) REFERENCES quality_decisions (org_id, lot_id, id)
);
CREATE TABLE handling_unit_contents (
  org_id uuid NOT NULL REFERENCES organizations,
  handling_unit_id uuid, object_id uuid,
  quantity integer NOT NULL CHECK (quantity > 0), event_id uuid NOT NULL,
  PRIMARY KEY (handling_unit_id, object_id),
  FOREIGN KEY (org_id, handling_unit_id) REFERENCES handling_units (org_id, id),
  FOREIGN KEY (org_id, object_id) REFERENCES operation_objects (org_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id)
);
-- Physical CONTENT projection changes retain the original packaging/issue facts in server_events.
CREATE TABLE command_idempotency (
  org_id uuid REFERENCES organizations, actor_scope text NOT NULL, operation text NOT NULL, request_id uuid,
  request_fingerprint bytea NOT NULL CHECK (octet_length(request_fingerprint) = 32),
  status_code integer NOT NULL CHECK (status_code BETWEEN 200 AND 599),
  response jsonb, event_id uuid,
  PRIMARY KEY (org_id, actor_scope, operation, request_id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id)
);
