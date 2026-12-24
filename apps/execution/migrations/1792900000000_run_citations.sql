-- Up Migration
-- Knowledge passages given to an agent for this run, and which of them its answer cites.
ALTER TABLE execution_runs ADD COLUMN citations jsonb;

-- Down Migration
ALTER TABLE execution_runs DROP COLUMN citations;
