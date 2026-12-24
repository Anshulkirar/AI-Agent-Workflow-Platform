-- Up Migration
ALTER TABLE workflows ADD COLUMN organization_id uuid, ADD COLUMN workspace_id uuid;
-- Existing rows move to their creator's personal workspace, whose ids equal the user id (see auth).
UPDATE workflows SET organization_id = user_id, workspace_id = user_id;
ALTER TABLE workflows ALTER COLUMN organization_id SET NOT NULL, ALTER COLUMN workspace_id SET NOT NULL;
DROP INDEX workflows_owner_updated_idx;
CREATE INDEX workflows_tenant_updated_idx ON workflows (organization_id, workspace_id, updated_at DESC);

-- Down Migration
DROP INDEX workflows_tenant_updated_idx;
CREATE INDEX workflows_owner_updated_idx ON workflows (user_id, updated_at DESC);
ALTER TABLE workflows DROP COLUMN organization_id, DROP COLUMN workspace_id;
