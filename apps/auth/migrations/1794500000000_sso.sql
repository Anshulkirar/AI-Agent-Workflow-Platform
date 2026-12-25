-- Up Migration

-- An organization may only assert email addresses in domains it has proven it controls (DNS TXT).
CREATE TABLE sso_domains (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid        NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  domain          text        NOT NULL,
  -- Published by the owner in DNS. Not a secret.
  token           text        NOT NULL,
  verified_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sso_domains_normalized CHECK (domain = lower(btrim(domain)))
);
CREATE UNIQUE INDEX sso_domains_org_key ON sso_domains (organization_id, domain);
-- Several organizations may claim a domain; only one can ever prove it.
CREATE UNIQUE INDEX sso_domains_verified_key ON sso_domains (domain) WHERE verified_at IS NOT NULL;

CREATE TABLE sso_connections (
  organization_id         uuid        PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
  provider                text        NOT NULL,
  enabled                 boolean     NOT NULL DEFAULT false,
  auto_provision          boolean     NOT NULL DEFAULT false,
  default_role            text        NOT NULL DEFAULT 'member',
  -- OpenID Connect (google, microsoft)
  client_id               text,
  client_secret_encrypted bytea,
  tenant_id               text,
  -- SAML
  idp_entity_id           text,
  idp_sso_url             text,
  idp_certificate         text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sso_connections_provider_check CHECK (provider IN ('google', 'microsoft', 'saml')),
  -- SSO can never hand out owner or admin.
  CONSTRAINT sso_connections_role_check CHECK (default_role IN ('member', 'viewer'))
);

-- Which identity-provider account belongs to which AgentFlow user.
CREATE TABLE sso_identities (
  organization_id uuid        NOT NULL REFERENCES sso_connections (organization_id) ON DELETE CASCADE,
  subject         text        NOT NULL,
  user_id         uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_login_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, subject),
  -- A reissued email address must not let a second IdP account take over the first one's user.
  UNIQUE (organization_id, user_id)
);

-- One sign-in attempt. Single use, short lived, tied to the browser that started it.
CREATE TABLE sso_login_states (
  state_hash      bytea       PRIMARY KEY,
  organization_id uuid        NOT NULL REFERENCES sso_connections (organization_id) ON DELETE CASCADE,
  browser_hash    bytea       NOT NULL,
  redirect_path   text        NOT NULL,
  nonce           text,
  code_verifier   text,
  saml_request_id text,
  -- SAML only: the verified assertion, waiting for the browser to prove it started the attempt.
  identity        jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL
);

-- Down Migration

DROP TABLE sso_login_states;
DROP TABLE sso_identities;
DROP TABLE sso_connections;
DROP TABLE sso_domains;
