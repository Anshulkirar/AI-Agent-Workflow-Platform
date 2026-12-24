-- Up Migration

CREATE TABLE organization_billing_details (
  organization_id uuid PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
  billing_email text,
  company text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  tax_id text NOT NULL DEFAULT '',
  stripe_customer_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE organization_payment_methods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('stripe', 'razorpay')),
  provider_method_id text NOT NULL,
  type text NOT NULL DEFAULT 'card',
  brand text,
  last4 text,
  exp_month integer,
  exp_year integer,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_method_id)
);
CREATE INDEX organization_payment_methods_org_idx ON organization_payment_methods (organization_id);

-- Down Migration
DROP TABLE organization_payment_methods;
DROP TABLE organization_billing_details;
