-- Up Migration
ALTER TABLE tool_integrations ADD COLUMN organization_id uuid, ADD COLUMN workspace_id uuid;
-- Existing rows move to their creator's personal workspace, whose ids equal the user id (see auth).
UPDATE tool_integrations SET organization_id = user_id, workspace_id = user_id;
ALTER TABLE tool_integrations ALTER COLUMN organization_id SET NOT NULL, ALTER COLUMN workspace_id SET NOT NULL;
-- Tool names are unique per workspace now, not per person.
ALTER TABLE tool_integrations DROP CONSTRAINT tool_integrations_user_id_name_key;
ALTER TABLE tool_integrations ADD CONSTRAINT tool_integrations_workspace_name_key UNIQUE (workspace_id, name);
DROP INDEX tool_integrations_owner_idx;
CREATE INDEX tool_integrations_tenant_idx ON tool_integrations (organization_id, workspace_id, created_at DESC);

-- Down Migration
DROP INDEX tool_integrations_tenant_idx;
CREATE INDEX tool_integrations_owner_idx ON tool_integrations (user_id, created_at DESC);
ALTER TABLE tool_integrations DROP CONSTRAINT tool_integrations_workspace_name_key;
ALTER TABLE tool_integrations ADD CONSTRAINT tool_integrations_user_id_name_key UNIQUE (user_id, name);
ALTER TABLE tool_integrations DROP COLUMN organization_id, DROP COLUMN workspace_id;
