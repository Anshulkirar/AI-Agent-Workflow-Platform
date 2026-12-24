-- Up Migration

-- Every model call, written before it is billed so that an unreachable billing service loses nothing.
-- No foreign key to the run: a billing record outlives it.
CREATE TABLE llm_usage (
  run_id uuid NOT NULL,
  step_id text NOT NULL,
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  input_tokens integer NOT NULL,
  output_tokens integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  billed_at timestamptz,
  billing_attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, step_id)
);
CREATE INDEX llm_usage_unbilled_idx ON llm_usage (billing_attempts, created_at) WHERE billed_at IS NULL;

-- Down Migration
DROP TABLE llm_usage;
