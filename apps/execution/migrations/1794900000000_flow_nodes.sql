-- Up Migration
-- Delays, sub-workflows and loops: a run can be waiting on a time or on another run.
ALTER TABLE execution_runs DROP CONSTRAINT execution_runs_status_check;
ALTER TABLE execution_runs ADD CONSTRAINT execution_runs_status_check
  CHECK (status IN ('queued', 'running', 'waiting', 'waiting_approval', 'completed', 'failed', 'cancelled'));
ALTER TABLE execution_runs
  ADD COLUMN parent_run_id uuid REFERENCES execution_runs(id) ON DELETE SET NULL,
  ADD COLUMN parent_node_id text,
  ADD COLUMN root_run_id uuid,
  ADD COLUMN depth integer NOT NULL DEFAULT 0,
  ADD COLUMN workflow_version integer;
CREATE INDEX execution_runs_parent_idx ON execution_runs (parent_run_id) WHERE parent_run_id IS NOT NULL;
CREATE INDEX execution_runs_root_idx ON execution_runs (root_run_id) WHERE root_run_id IS NOT NULL;
CREATE INDEX execution_runs_waiting_idx ON execution_runs (id) WHERE status = 'waiting';

ALTER TABLE workflow_node_runs
  ADD COLUMN wake_at timestamptz,
  ADD COLUMN child_run_id uuid REFERENCES execution_runs(id) ON DELETE SET NULL,
  -- Loop position, collected results and retry count.
  ADD COLUMN state jsonb;

-- Down Migration
ALTER TABLE workflow_node_runs DROP COLUMN wake_at, DROP COLUMN child_run_id, DROP COLUMN state;
DROP INDEX execution_runs_waiting_idx;
UPDATE execution_runs SET status = 'cancelled' WHERE status = 'waiting';
ALTER TABLE execution_runs DROP CONSTRAINT execution_runs_status_check;
ALTER TABLE execution_runs ADD CONSTRAINT execution_runs_status_check
  CHECK (status IN ('queued', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled'));
ALTER TABLE execution_runs DROP COLUMN parent_run_id, DROP COLUMN parent_node_id, DROP COLUMN root_run_id,
  DROP COLUMN depth, DROP COLUMN workflow_version;
