-- Up Migration

CREATE TABLE api_keys (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid        NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  workspace_id    uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  -- Requests made with the key act as this user, so it stops working when they lose access.
  created_by      uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name            text        NOT NULL,
  -- SHA-256 of the secret. The secret itself is never stored.
  key_hash        bytea       NOT NULL,
  prefix          text        NOT NULL,
  last4           text        NOT NULL,
  scopes          text[]      NOT NULL,
  expires_at      timestamptz,
  revoked_at      timestamptz,
  last_used_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_keys_name_length CHECK (char_length(btrim(name)) BETWEEN 3 AND 100),
  CONSTRAINT api_keys_hash_length CHECK (octet_length(key_hash) = 32),
  CONSTRAINT api_keys_scopes CHECK (cardinality(scopes) > 0 AND scopes <@ ARRAY['agents:run', 'runs:read'])
);
CREATE UNIQUE INDEX api_keys_hash_key ON api_keys (key_hash);
CREATE UNIQUE INDEX api_keys_active_name_key ON api_keys (workspace_id, lower(name)) WHERE revoked_at IS NULL;
CREATE INDEX api_keys_workspace_idx ON api_keys (organization_id, workspace_id, created_at DESC);

CREATE TABLE api_key_usage (
  api_key_id uuid    NOT NULL REFERENCES api_keys (id) ON DELETE CASCADE,
  day        date    NOT NULL,
  requests   integer NOT NULL,
  PRIMARY KEY (api_key_id, day)
);

-- Down Migration

DROP TABLE api_key_usage;
DROP TABLE api_keys;
