-- Up Migration

-- One connected account per integration per workspace. Tokens are AES-256-GCM encrypted.
CREATE TABLE oauth_connections (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid        NOT NULL,
  workspace_id     uuid        NOT NULL,
  integration_id   text        NOT NULL,
  provider         text        NOT NULL,
  account_id       text        NOT NULL,
  account_name     text        NOT NULL,
  -- Permission keys the provider actually granted.
  scopes           text[]      NOT NULL DEFAULT '{}',
  tokens_encrypted text        NOT NULL,
  expires_at       timestamptz,
  status           text        NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'error')),
  last_error       text,
  connected_by     uuid        NOT NULL,
  connected_at     timestamptz NOT NULL DEFAULT now(),
  last_tested_at   timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, integration_id)
);
CREATE INDEX oauth_connections_account_idx ON oauth_connections (provider, account_id);

-- Authorizations in progress. Each state works once, for the user and workspace that started it.
CREATE TABLE oauth_states (
  state_hash      bytea       PRIMARY KEY,
  user_id         uuid        NOT NULL,
  organization_id uuid        NOT NULL,
  workspace_id    uuid        NOT NULL,
  integration_id  text        NOT NULL,
  scopes          text[]      NOT NULL,
  code_verifier   text        NOT NULL,
  expires_at      timestamptz NOT NULL
);

-- Down Migration

DROP TABLE oauth_states;
DROP TABLE oauth_connections;
