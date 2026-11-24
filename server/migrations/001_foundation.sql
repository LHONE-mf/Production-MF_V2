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
CREATE TABLE security_audit (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations, actor_id uuid,
  employee_id uuid, device_id uuid, action text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(), reason text, detail jsonb NOT NULL,
  FOREIGN KEY (org_id, actor_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
);

CREATE TABLE command_idempotency (
  org_id uuid REFERENCES organizations, actor_scope text NOT NULL, operation text NOT NULL, request_id uuid,
  request_fingerprint bytea NOT NULL CHECK (octet_length(request_fingerprint) = 32),
  status_code integer NOT NULL CHECK (status_code BETWEEN 200 AND 599),
  response jsonb, event_id uuid,
  PRIMARY KEY (org_id, actor_scope, operation, request_id),
  CHECK (event_id IS NULL)
);

-- Bound once per database so another environment cannot reuse its sessions.
CREATE TABLE app_installation (
  singleton boolean PRIMARY KEY CHECK (singleton),
  environment text NOT NULL CHECK (environment IN ('test','production')),
  id uuid NOT NULL UNIQUE
);
CREATE TABLE device_challenges (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, device_id uuid NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 32),
  approval_epoch bigint NOT NULL, expires_at timestamptz NOT NULL,
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
);
CREATE INDEX device_challenges_expiry ON device_challenges (expires_at);
CREATE INDEX sessions_device ON sessions (org_id, device_id) WHERE revoked_at IS NULL;
