-- Up Migration
ALTER TABLE knowledge_sources ADD COLUMN organization_id uuid, ADD COLUMN workspace_id uuid;
-- Existing rows move to their creator's personal workspace, whose ids equal the user id (see auth).
UPDATE knowledge_sources SET organization_id = user_id, workspace_id = user_id;
ALTER TABLE knowledge_sources ALTER COLUMN organization_id SET NOT NULL, ALTER COLUMN workspace_id SET NOT NULL;
DROP INDEX knowledge_sources_user_idx;
CREATE INDEX knowledge_sources_tenant_idx ON knowledge_sources (organization_id, workspace_id, created_at DESC);

-- Down Migration
DROP INDEX knowledge_sources_tenant_idx;
CREATE INDEX knowledge_sources_user_idx ON knowledge_sources (user_id, created_at DESC);
ALTER TABLE knowledge_sources DROP COLUMN organization_id, DROP COLUMN workspace_id;
