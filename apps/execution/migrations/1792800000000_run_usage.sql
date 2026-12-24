-- Up Migration
-- LLM provider, model and token usage. NULL for runs and log lines that made no model call.
ALTER TABLE execution_runs ADD COLUMN usage jsonb;
ALTER TABLE execution_logs ADD COLUMN usage jsonb;

-- Down Migration
ALTER TABLE execution_logs DROP COLUMN usage;
ALTER TABLE execution_runs DROP COLUMN usage;
