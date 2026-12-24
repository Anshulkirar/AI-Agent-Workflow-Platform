-- Up Migration

CREATE TABLE organizations (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text        NOT NULL,
  slug       text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organizations_name_length CHECK (char_length(btrim(name)) BETWEEN 2 AND 100),
  CONSTRAINT organizations_slug_format CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$')
);
CREATE UNIQUE INDEX organizations_slug_key ON organizations (slug);

CREATE TABLE workspaces (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid        NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name            text        NOT NULL,
  description     text        NOT NULL DEFAULT '',
  -- Archived, never deleted: the workspace's resources live in other services' databases.
  archived_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspaces_name_length CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  CONSTRAINT workspaces_description_length CHECK (char_length(description) <= 500)
);
CREATE UNIQUE INDEX workspaces_name_key ON workspaces (organization_id, lower(name));

CREATE TABLE memberships (
  organization_id uuid        NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  user_id         uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role            text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id),
  CONSTRAINT memberships_role_check CHECK (role IN ('owner', 'admin', 'member', 'viewer'))
);
CREATE INDEX memberships_user_idx ON memberships (user_id);

CREATE TABLE invitations (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid        NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  email           text        NOT NULL,
  role            text        NOT NULL,
  -- SHA-256 of the invitation token, like session tokens.
  token_hash      bytea       NOT NULL,
  invited_by      uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invitations_email_normalized CHECK (email = lower(btrim(email))),
  CONSTRAINT invitations_role_check CHECK (role IN ('admin', 'member', 'viewer')),
  CONSTRAINT invitations_token_hash_length CHECK (octet_length(token_hash) = 32)
);
CREATE UNIQUE INDEX invitations_token_hash_key ON invitations (token_hash);
CREATE UNIQUE INDEX invitations_email_key ON invitations (organization_id, email);

-- Every existing user gets a personal organization and workspace whose ids EQUAL the user id.
-- That lets each resource service backfill its own rows without reading this database.
INSERT INTO organizations (id, name, slug)
  SELECT id, left(btrim(name), 80) || '''s organization', 'org-' || left(replace(id::text, '-', ''), 28)
  FROM users;
INSERT INTO workspaces (id, organization_id, name) SELECT id, id, 'General' FROM users;
INSERT INTO memberships (organization_id, user_id, role) SELECT id, id, 'owner' FROM users;

-- Down Migration

DROP TABLE invitations;
DROP TABLE memberships;
DROP TABLE workspaces;
DROP TABLE organizations;
