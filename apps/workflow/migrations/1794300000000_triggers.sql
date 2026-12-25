-- Up Migration

CREATE TABLE workflow_triggers (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id     uuid        NOT NULL REFERENCES workflows (id) ON DELETE CASCADE,
  organization_id uuid        NOT NULL,
  workspace_id    uuid        NOT NULL,
  -- Runs started by this trigger act as this user, so they stop when the user loses access.
  created_by      uuid        NOT NULL,
  type            text        NOT NULL CHECK (type IN ('schedule', 'webhook')),
  name            text        NOT NULL,
  enabled         boolean     NOT NULL DEFAULT true,
  input           jsonb       NOT NULL DEFAULT '{}'::jsonb,
  -- Schedules
  cron            text,
  timezone        text,
  next_run_at     timestamptz,
  -- Webhooks. The signing secret is needed to check signatures, so it is encrypted, not hashed.
  webhook_token   text,
  webhook_secret  bytea,
  last_fired_at   timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workflow_triggers_config CHECK (
    (type = 'schedule' AND cron IS NOT NULL AND timezone IS NOT NULL) OR
    (type = 'webhook' AND webhook_token IS NOT NULL AND webhook_secret IS NOT NULL)
  )
);
CREATE UNIQUE INDEX workflow_triggers_token_key ON workflow_triggers (webhook_token);
CREATE INDEX workflow_triggers_workflow_idx ON workflow_triggers (workflow_id, created_at);
CREATE INDEX workflow_triggers_due_idx ON workflow_triggers (next_run_at) WHERE type = 'schedule' AND enabled;

-- Trigger history, and the queue of firings the worker has yet to turn into runs.
CREATE TABLE workflow_trigger_events (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger_id      uuid        NOT NULL REFERENCES workflow_triggers (id) ON DELETE CASCADE,
  source          text        NOT NULL CHECK (source IN ('schedule', 'webhook')),
  scheduled_for   timestamptz,
  delivery_id     text,
  signature_hash  bytea,
  input           jsonb       NOT NULL,
  status          text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dispatched', 'skipped', 'failed')),
  reason          text,
  run_id          uuid,
  -- Copied from the execution service's run by the worker.
  run_status      text,
  run_error       text,
  attempts        integer     NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz
);
-- These three make a firing happen once: per scheduled time, per delivery id, per signed request.
CREATE UNIQUE INDEX workflow_trigger_events_schedule_key ON workflow_trigger_events (trigger_id, scheduled_for);
CREATE UNIQUE INDEX workflow_trigger_events_delivery_key ON workflow_trigger_events (trigger_id, delivery_id);
CREATE UNIQUE INDEX workflow_trigger_events_signature_key ON workflow_trigger_events (trigger_id, signature_hash);
CREATE INDEX workflow_trigger_events_history_idx ON workflow_trigger_events (trigger_id, created_at DESC);
CREATE INDEX workflow_trigger_events_pending_idx ON workflow_trigger_events (next_attempt_at) WHERE status = 'pending';
CREATE INDEX workflow_trigger_events_unfinished_idx ON workflow_trigger_events (created_at) WHERE status = 'dispatched' AND finished_at IS NULL;

-- Down Migration

DROP TABLE workflow_trigger_events;
DROP TABLE workflow_triggers;
