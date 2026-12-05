CREATE TABLE production_orders (
  org_id uuid NOT NULL REFERENCES organizations (id),
  id uuid PRIMARY KEY,
  number bigint NOT NULL CHECK (number > 0),
  draft_id uuid NOT NULL UNIQUE,
  draft_revision integer NOT NULL CHECK (draft_revision > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  source text NOT NULL CHECK (source IN ('card','experimental','copy')),
  copied_from_id uuid,
  status text NOT NULL CHECK (status IN ('submitted','returned','approved')),
  current_version_id uuid,
  approved_version_id uuid,
  CHECK ((source = 'copy') = (copied_from_id IS NOT NULL)),
  CHECK (status <> 'approved' OR (approved_version_id IS NOT NULL AND approved_version_id = current_version_id)),
  FOREIGN KEY (org_id, created_by) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, created_by, draft_id) REFERENCES production_order_drafts (org_id, owner_id, id),
  FOREIGN KEY (draft_id, draft_revision) REFERENCES server_changes (draft_id, draft_revision),
  UNIQUE (org_id, number),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, copied_from_id) REFERENCES production_orders (org_id, id)
);

CREATE TABLE production_order_versions (
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  version integer NOT NULL CHECK (version > 0),
  base_version_id uuid,
  proposal boolean NOT NULL,
  tech_card_version_id uuid,
  card_draft_version_id uuid,
  author_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  FOREIGN KEY (org_id, order_id) REFERENCES production_orders (org_id, id),
  FOREIGN KEY (org_id, order_id, base_version_id) REFERENCES production_order_versions (org_id, order_id, id),
  FOREIGN KEY (org_id, tech_card_version_id) REFERENCES tech_card_versions (org_id, id),
  FOREIGN KEY (org_id, card_draft_version_id) REFERENCES tech_card_versions (org_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, order_id, id),
  UNIQUE (order_id, version)
);

ALTER TABLE production_orders
  ADD FOREIGN KEY (org_id, id, current_version_id) REFERENCES production_order_versions (org_id, order_id, id),
  ADD FOREIGN KEY (org_id, id, approved_version_id) REFERENCES production_order_versions (org_id, order_id, id);

CREATE TABLE order_decisions (
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  version_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('submit','approve','force_approve','return','resubmit','continue_after_withdrawal','pause_after_withdrawal')),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  author_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (org_id, order_id, version_id) REFERENCES production_order_versions (org_id, order_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  PRIMARY KEY (version_id, action)
);

CREATE UNIQUE INDEX order_single_approval ON order_decisions (version_id) WHERE action IN ('approve','force_approve');
CREATE UNIQUE INDEX order_single_withdrawal_decision ON order_decisions (version_id)
  WHERE action IN ('continue_after_withdrawal','pause_after_withdrawal');
