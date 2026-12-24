-- Up Migration

CREATE TABLE notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedupe_key text NOT NULL,
  recipient_email text NOT NULL,
  recipient_name text NOT NULL DEFAULT '',
  template text NOT NULL,
  subject text NOT NULL,
  variables jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 8,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  failed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (recipient_email, dedupe_key),
  CONSTRAINT notification_outbox_status_check CHECK (status IN ('pending','processing','sent','failed'))
);
CREATE INDEX notification_outbox_delivery_idx ON notification_outbox(status,next_attempt_at);

CREATE TABLE password_reset_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT password_reset_token_hash_length CHECK (octet_length(token_hash)=32)
);
CREATE INDEX password_reset_tokens_user_idx ON password_reset_tokens(user_id);

-- Down Migration
DROP TABLE password_reset_tokens;
DROP TABLE notification_outbox;
