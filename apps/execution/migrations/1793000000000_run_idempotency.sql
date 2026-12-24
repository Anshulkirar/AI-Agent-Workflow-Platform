-- Up Migration

ALTER TABLE execution_runs ADD COLUMN idempotency_key text;
ALTER TABLE execution_runs ADD CONSTRAINT execution_runs_idempotency_key
  UNIQUE (organization_id, workspace_id, user_id, idempotency_key);

-- Down Migration
ALTER TABLE execution_runs DROP CONSTRAINT execution_runs_idempotency_key;
ALTER TABLE execution_runs DROP COLUMN idempotency_key;
