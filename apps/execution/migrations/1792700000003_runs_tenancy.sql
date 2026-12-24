-- Up Migration
ALTER TABLE execution_runs ADD COLUMN organization_id uuid, ADD COLUMN workspace_id uuid;
-- Existing rows move to their creator's personal workspace, whose ids equal the user id (see auth).
UPDATE execution_runs SET organization_id = user_id, workspace_id = user_id;
ALTER TABLE execution_runs ALTER COLUMN organization_id SET NOT NULL, ALTER COLUMN workspace_id SET NOT NULL;
DROP INDEX execution_runs_owner_created_idx;
CREATE INDEX execution_runs_tenant_created_idx ON execution_runs (organization_id, workspace_id, created_at DESC);

-- Down Migration
DROP INDEX execution_runs_tenant_created_idx;
CREATE INDEX execution_runs_owner_created_idx ON execution_runs (user_id, created_at DESC);
ALTER TABLE execution_runs DROP COLUMN organization_id, DROP COLUMN workspace_id;
