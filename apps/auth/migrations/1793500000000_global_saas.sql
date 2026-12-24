-- Up Migration

ALTER TABLE organization_billing_details
  ADD COLUMN country_code char(2),
  ADD COLUMN region text NOT NULL DEFAULT '',
  ADD COLUMN postal_code text NOT NULL DEFAULT '',
  ADD COLUMN timezone text NOT NULL DEFAULT 'UTC',
  ADD COLUMN locale text NOT NULL DEFAULT 'en-US',
  ADD COLUMN currency text NOT NULL DEFAULT 'USD';

ALTER TABLE notification_outbox ADD COLUMN locale text NOT NULL DEFAULT 'en-US';

CREATE TABLE regional_tax_rules (
  country_code char(2) PRIMARY KEY,
  currency char(3) NOT NULL,
  tax_name text NOT NULL,
  tax_rate_bps integer NOT NULL CHECK (tax_rate_bps BETWEEN 0 AND 100000),
  reverse_charge boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO regional_tax_rules (country_code,currency,tax_name,tax_rate_bps,reverse_charge) VALUES
  ('IN','INR','GST',0,false),
  ('US','USD','Sales tax',0,false)
ON CONFLICT (country_code) DO NOTHING;

CREATE TABLE regional_payment_config (
  region_code text PRIMARY KEY,
  country_code char(2) NOT NULL,
  currency char(3) NOT NULL,
  provider text NOT NULL CHECK (provider IN ('razorpay','stripe')),
  active boolean NOT NULL DEFAULT true
);

INSERT INTO regional_payment_config (region_code,country_code,currency,provider) VALUES
  ('IN','IN','INR','razorpay'),
  ('GLOBAL','US','USD','stripe')
ON CONFLICT (region_code) DO NOTHING;

-- Down Migration
DROP TABLE regional_payment_config;
DROP TABLE regional_tax_rules;
ALTER TABLE notification_outbox DROP COLUMN locale;
ALTER TABLE organization_billing_details
  DROP COLUMN currency,
  DROP COLUMN locale,
  DROP COLUMN timezone,
  DROP COLUMN postal_code,
  DROP COLUMN region,
  DROP COLUMN country_code;
