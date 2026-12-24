-- Up Migration

-- Every subscription created at a provider, and the plan it pays for.
CREATE TABLE provider_subscriptions (
  provider text NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
  provider_subscription_id text NOT NULL,
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  attempt_id uuid REFERENCES payment_attempts (id) ON DELETE SET NULL,
  plan_code text NOT NULL REFERENCES subscription_plans (code),
  billing_interval text NOT NULL,
  amount_minor integer NOT NULL,
  currency text NOT NULL,
  tax_rate_bps integer NOT NULL DEFAULT 0,
  -- Provider times of the newest payment and status events applied, so late deliveries change nothing.
  last_paid_at timestamptz,
  last_event_at timestamptz,
  -- Replaced by another subscription: must be canceled at the provider.
  superseded_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, provider_subscription_id)
);
CREATE INDEX provider_subscriptions_org_idx ON provider_subscriptions (organization_id);

-- The one that currently pays for the organization's plan.
ALTER TABLE organization_subscriptions
  ADD COLUMN provider text,
  ADD COLUMN provider_subscription_id text;

ALTER TABLE payment_attempts ADD COLUMN tax_rate_bps integer NOT NULL DEFAULT 0;

-- Razorpay charges a stored plan object; one per price.
CREATE TABLE razorpay_plans (
  provider_plan_id text PRIMARY KEY,
  plan_code text NOT NULL REFERENCES subscription_plans (code),
  billing_interval text NOT NULL,
  amount_minor integer NOT NULL,
  currency text NOT NULL,
  UNIQUE (plan_code, billing_interval, amount_minor, currency)
);

-- A renewal is confirmed a little after the period ends, so an auto-renewing subscription keeps its
-- plan for a few days. A canceled one stops on time.
CREATE FUNCTION subscription_lapsed(s organization_subscriptions) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT s.status = 'expired'
    OR (s.status = 'trialing' AND s.trial_ends_at <= now())
    OR COALESCE(s.current_period_end + CASE
         WHEN s.provider_subscription_id IS NOT NULL AND s.status IN ('active', 'past_due')
         THEN interval '3 days' ELSE interval '0' END <= now(), false)
$$;

-- Down Migration

DROP FUNCTION subscription_lapsed(organization_subscriptions);
DROP TABLE razorpay_plans;
ALTER TABLE payment_attempts DROP COLUMN tax_rate_bps;
ALTER TABLE organization_subscriptions DROP COLUMN provider, DROP COLUMN provider_subscription_id;
DROP TABLE provider_subscriptions;
