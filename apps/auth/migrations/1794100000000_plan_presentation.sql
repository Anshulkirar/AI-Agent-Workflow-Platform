-- Up Migration

-- What the pricing page says beyond the limits (which it reads from entitlements).
ALTER TABLE subscription_plans
  ADD COLUMN highlights text[] NOT NULL DEFAULT '{}',
  ADD COLUMN featured boolean NOT NULL DEFAULT false;

UPDATE subscription_plans SET highlights = '{"Community integrations"}' WHERE code = 'free';
UPDATE subscription_plans SET highlights = '{"All 100+ integrations","Workflows & scheduling"}', featured = true WHERE code = 'pro';
UPDATE subscription_plans SET highlights = '{"SSO & audit logs","Dedicated infrastructure","Priority support & SLA"}' WHERE code = 'enterprise';

-- Down Migration

ALTER TABLE subscription_plans DROP COLUMN highlights, DROP COLUMN featured;
