ALTER TABLE app_installation ADD COLUMN sync_epoch uuid NOT NULL DEFAULT gen_random_uuid();

CREATE TABLE private_device_backups (
  org_id uuid NOT NULL, owner_id uuid NOT NULL, id uuid NOT NULL,
  source_device_id uuid NOT NULL, format_version smallint NOT NULL CHECK (format_version = 1),
  status text NOT NULL CHECK (status IN ('pending_files', 'verified')),
  manifest_hash bytea NOT NULL CHECK (octet_length(manifest_hash)=32),
  nonce bytea NOT NULL CHECK (octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (octet_length(tag)=16), ciphertext bytea NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, owner_id, id),
  FOREIGN KEY (org_id, owner_id) REFERENCES employees (org_id,id),
  FOREIGN KEY (org_id, source_device_id) REFERENCES devices (org_id,id)
);
