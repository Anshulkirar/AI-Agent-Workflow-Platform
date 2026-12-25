-- Up Migration

-- Organization-wide analytics filter by date across workspaces; the (organization, workspace, date)
-- index can't serve that. Single-workspace queries keep using it.
CREATE INDEX execution_runs_org_created_idx ON execution_runs (organization_id, created_at);

-- Down Migration

DROP INDEX execution_runs_org_created_idx;
