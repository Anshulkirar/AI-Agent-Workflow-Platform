-- Up Migration
-- A run may be pinned to one agent version, and may run without the agent's tools (evaluations).
ALTER TABLE execution_runs
  ADD COLUMN agent_version integer,
  ADD COLUMN tools_disabled boolean NOT NULL DEFAULT false;

-- Down Migration
ALTER TABLE execution_runs DROP COLUMN agent_version, DROP COLUMN tools_disabled;
