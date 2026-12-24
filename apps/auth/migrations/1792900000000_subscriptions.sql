-- Up Migration

CREATE TABLE subscription_plans (
  code text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL,
  monthly_cents integer,
  yearly_cents integer,
  trial_days integer NOT NULL DEFAULT 0,
  entitlements jsonb NOT NULL,
  active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL
);

INSERT INTO subscription_plans (code, name, description, monthly_cents, yearly_cents, trial_days, entitlements, sort_order) VALUES
  ('free', 'Free', 'For individuals exploring AI agents.', 0, 0, 0, '{"agents":3,"workflows":3,"team_members":2,"executions":500,"usage_units":500,"history_days":7,"knowledge_gb":1}', 10),
  ('starter', 'Starter', 'For solo builders launching their first workflows.', 1900, 18240, 14, '{"agents":10,"workflows":10,"team_members":3,"executions":5000,"usage_units":5000,"history_days":30,"knowledge_gb":5}', 20),
  ('pro', 'Pro', 'For teams shipping agents to production.', 4900, 47040, 14, '{"agents":-1,"workflows":50,"team_members":10,"executions":25000,"usage_units":25000,"history_days":90,"knowledge_gb":20}', 30),
  ('business', 'Business', 'For growing organizations needing control and scale.', 9900, 95040, 14, '{"agents":-1,"workflows":-1,"team_members":50,"executions":100000,"usage_units":100000,"history_days":365,"knowledge_gb":100}', 40),
  ('enterprise', 'Enterprise', 'For organizations with advanced needs.', NULL, NULL, 14, '{"agents":-1,"workflows":-1,"team_members":-1,"executions":-1,"usage_units":-1,"history_days":365,"knowledge_gb":-1}', 50);

CREATE TABLE organization_subscriptions (
  organization_id uuid PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
  plan_code text NOT NULL REFERENCES subscription_plans (code),
  billing_interval text NOT NULL DEFAULT 'monthly',
  status text NOT NULL DEFAULT 'active',
  trial_started_at timestamptz,
  trial_ends_at timestamptz,
  current_period_start timestamptz NOT NULL DEFAULT now(),
  current_period_end timestamptz,
  cancel_at timestamptz,
  canceled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organization_subscriptions_interval_check CHECK (billing_interval IN ('monthly', 'yearly')),
  CONSTRAINT organization_subscriptions_status_check CHECK (status IN ('trialing', 'active', 'past_due', 'canceled', 'expired'))
);

CREATE TABLE subscription_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  plan_code text NOT NULL REFERENCES subscription_plans (code),
  event_type text NOT NULL,
  from_plan_code text REFERENCES subscription_plans (code),
  billing_interval text,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscription_events_org_created_idx ON subscription_events (organization_id, created_at DESC);

INSERT INTO organization_subscriptions (organization_id, plan_code)
SELECT id, 'free' FROM organizations;

-- Down Migration

DROP TABLE subscription_events;
DROP TABLE organization_subscriptions;
DROP TABLE subscription_plans;
