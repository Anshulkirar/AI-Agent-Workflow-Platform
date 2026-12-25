-- Up Migration

-- An administrator viewing the product as a customer. It stays the administrator's own session.
ALTER TABLE sessions
  ADD COLUMN impersonated_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN impersonation_expires_at timestamptz;

-- "This session proved password and second factor again recently."
CREATE TABLE platform_elevations (
  session_id uuid        PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

ALTER TABLE refunds
  ADD COLUMN request_key text,
  ADD COLUMN reason text,
  ADD COLUMN requested_by uuid REFERENCES users (id) ON DELETE SET NULL;
CREATE UNIQUE INDEX refunds_request_key ON refunds (request_key);
CREATE INDEX refunds_payment_idx ON refunds (payment_id);
CREATE INDEX payments_created_idx ON payments (created_at DESC);
CREATE INDEX platform_audit_logs_action_idx ON platform_audit_logs (action, created_at DESC);

-- The audit trail can be added to, not rewritten. (actor_user_id is left out so that deleting a
-- user can still clear it.)
CREATE FUNCTION platform_audit_logs_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'platform_audit_logs is append-only';
END $$;
CREATE TRIGGER platform_audit_logs_append_only
  BEFORE DELETE OR UPDATE OF action, target_type, target_id, metadata, created_at ON platform_audit_logs
  FOR EACH ROW EXECUTE FUNCTION platform_audit_logs_append_only();

-- Down Migration

DROP TRIGGER platform_audit_logs_append_only ON platform_audit_logs;
DROP FUNCTION platform_audit_logs_append_only();
DROP INDEX platform_audit_logs_action_idx;
DROP INDEX payments_created_idx;
DROP INDEX refunds_payment_idx;
DROP INDEX refunds_request_key;
ALTER TABLE refunds DROP COLUMN request_key, DROP COLUMN reason, DROP COLUMN requested_by;
DROP TABLE platform_elevations;
ALTER TABLE sessions DROP COLUMN impersonated_user_id, DROP COLUMN impersonation_expires_at;
