-- Up Migration

CREATE TABLE user_totp (
  user_id          uuid        PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  -- AES-256-GCM: iv || auth tag || ciphertext. The key is never in the database.
  secret_encrypted bytea       NOT NULL,
  -- NULL while enrollment is waiting for its first correct code; sign-in ignores such rows.
  enabled_at       timestamptz,
  -- The 30-second step of the last accepted code, so a code can't be used twice.
  last_used_step   bigint,
  -- Guesses since the last success, across sign-ins, IPs and replicas.
  failed_attempts  integer     NOT NULL DEFAULT 0,
  locked_until     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_recovery_codes (
  user_id   uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash bytea       NOT NULL,
  used_at   timestamptz,
  PRIMARY KEY (user_id, code_hash)
);

-- A correct password for an account with 2FA. Not a session: it only allows trying a code.
CREATE TABLE login_challenges (
  token_hash bytea       PRIMARY KEY,
  user_id    uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  remember   boolean     NOT NULL,
  attempts   integer     NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL
);
CREATE INDEX login_challenges_user_idx ON login_challenges (user_id);

-- Down Migration

DROP TABLE login_challenges;
DROP TABLE user_recovery_codes;
DROP TABLE user_totp;
