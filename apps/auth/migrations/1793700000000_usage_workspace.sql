-- Up Migration

ALTER TABLE usage_ledger ADD COLUMN workspace_id uuid REFERENCES workspaces (id) ON DELETE SET NULL;

-- Down Migration
ALTER TABLE usage_ledger DROP COLUMN workspace_id;
