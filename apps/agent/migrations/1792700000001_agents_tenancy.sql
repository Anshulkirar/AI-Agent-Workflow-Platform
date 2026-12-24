-- Up Migration
ALTER TABLE agents ADD COLUMN organization_id uuid, ADD COLUMN workspace_id uuid;
-- Existing rows move to their creator's personal workspace, whose ids equal the user id (see auth).
UPDATE agents SET organization_id = user_id, workspace_id = user_id;
ALTER TABLE agents ALTER COLUMN organization_id SET NOT NULL, ALTER COLUMN workspace_id SET NOT NULL;
DROP INDEX agents_owner_updated_idx;
CREATE INDEX agents_tenant_updated_idx ON agents (organization_id, workspace_id, updated_at DESC);

-- Down Migration
DROP INDEX agents_tenant_updated_idx;
CREATE INDEX agents_owner_updated_idx ON agents (user_id, updated_at DESC);
ALTER TABLE agents DROP COLUMN organization_id, DROP COLUMN workspace_id;
