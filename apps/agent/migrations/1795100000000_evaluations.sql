-- Up Migration
CREATE TABLE agent_eval_datasets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  name text NOT NULL,
  -- [{id, name, input, check, expected}]
  cases jsonb NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_eval_datasets_agent_idx ON agent_eval_datasets (agent_id, created_at DESC);

CREATE TABLE agent_evaluations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  -- Results stay when their dataset is deleted, so the name is copied.
  dataset_id uuid REFERENCES agent_eval_datasets(id) ON DELETE SET NULL,
  dataset_name text NOT NULL,
  agent_version integer NOT NULL,
  allow_tools boolean NOT NULL DEFAULT false,
  started_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_evaluations_agent_idx ON agent_evaluations (agent_id, created_at DESC);

CREATE TABLE agent_eval_results (
  evaluation_id uuid NOT NULL REFERENCES agent_evaluations(id) ON DELETE CASCADE,
  case_id uuid NOT NULL,
  position integer NOT NULL,
  -- The case as it was when the evaluation ran.
  test_case jsonb NOT NULL,
  run_id uuid,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'passed', 'failed', 'completed', 'error')),
  output text,
  error text,
  duration_ms integer,
  prompt_tokens integer,
  completion_tokens integer,
  PRIMARY KEY (evaluation_id, case_id)
);

CREATE TABLE agent_audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  -- No foreign key: the history of a deleted agent is kept.
  agent_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_audit_events_agent_idx ON agent_audit_events (agent_id, id DESC);
CREATE FUNCTION agent_audit_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'agent_audit_events is append-only'; END $$;
CREATE TRIGGER agent_audit_events_append_only BEFORE UPDATE OR DELETE ON agent_audit_events
  FOR EACH ROW EXECUTE FUNCTION agent_audit_events_append_only();

-- Down Migration
DROP TABLE agent_audit_events;
DROP FUNCTION agent_audit_events_append_only();
DROP TABLE agent_eval_results, agent_evaluations, agent_eval_datasets;
