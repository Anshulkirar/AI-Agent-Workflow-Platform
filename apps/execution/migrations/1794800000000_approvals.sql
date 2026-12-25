-- Up Migration

-- A run can now stop at an approval node and wait for a person, without holding a worker.
ALTER TABLE execution_runs DROP CONSTRAINT execution_runs_status_check;
ALTER TABLE execution_runs ADD CONSTRAINT execution_runs_status_check
  CHECK (status IN ('queued', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled'));
ALTER TABLE execution_runs
  -- The graph as it was when the run first paused. It resumes with this one, so that editing the
  -- workflow meanwhile cannot change what was approved.
  ADD COLUMN graph jsonb,
  ADD COLUMN paused_at timestamptz,
  -- Time spent waiting for people; not counted in duration_ms.
  ADD COLUMN waiting_ms bigint NOT NULL DEFAULT 0;

ALTER TABLE workflow_node_runs DROP CONSTRAINT workflow_node_runs_status_check;
ALTER TABLE workflow_node_runs ADD CONSTRAINT workflow_node_runs_status_check
  CHECK (status IN ('pending', 'queued', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'skipped'));

CREATE TABLE run_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES execution_runs(id) ON DELETE CASCADE,
  node_id text NOT NULL,
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  title text NOT NULL,
  instructions text NOT NULL DEFAULT '',
  -- What the node received: the thing being approved.
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  approver_role text NOT NULL CHECK (approver_role IN ('owner', 'admin', 'developer', 'member')),
  require_different_person boolean NOT NULL DEFAULT false,
  requested_by uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
  expires_at timestamptz NOT NULL,
  decided_by uuid,
  decided_at timestamptz,
  notified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, node_id)
);
CREATE INDEX run_approvals_tenant_idx ON run_approvals (organization_id, workspace_id, status, created_at DESC);
CREATE INDEX run_approvals_pending_idx ON run_approvals (expires_at) WHERE status = 'pending';

CREATE TABLE approval_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  approval_id uuid NOT NULL REFERENCES run_approvals(id) ON DELETE CASCADE,
  -- Null for what the system does by itself, such as a timeout.
  actor_id uuid,
  action text NOT NULL CHECK (action IN ('requested', 'commented', 'approved', 'rejected', 'expired', 'cancelled')),
  comment text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approval_events_approval_idx ON approval_events (approval_id, id);

-- History is only ever added to.
CREATE FUNCTION approval_events_no_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'approval_events is append-only';
END $$;
CREATE TRIGGER approval_events_append_only BEFORE UPDATE ON approval_events
  FOR EACH ROW EXECUTE FUNCTION approval_events_no_update();

-- Down Migration

DROP TABLE approval_events;
DROP FUNCTION approval_events_no_update();
DROP TABLE run_approvals;
UPDATE execution_runs SET status = 'cancelled' WHERE status = 'waiting_approval';
UPDATE workflow_node_runs SET status = 'cancelled' WHERE status = 'waiting';
ALTER TABLE workflow_node_runs DROP CONSTRAINT workflow_node_runs_status_check;
ALTER TABLE workflow_node_runs ADD CONSTRAINT workflow_node_runs_status_check
  CHECK (status IN ('pending', 'queued', 'running', 'completed', 'failed', 'cancelled', 'skipped'));
ALTER TABLE execution_runs DROP COLUMN graph, DROP COLUMN paused_at, DROP COLUMN waiting_ms;
ALTER TABLE execution_runs DROP CONSTRAINT execution_runs_status_check;
ALTER TABLE execution_runs ADD CONSTRAINT execution_runs_status_check
  CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled'));
