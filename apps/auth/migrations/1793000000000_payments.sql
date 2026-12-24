-- Up Migration

CREATE TABLE payment_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  plan_code text NOT NULL REFERENCES subscription_plans (code),
  provider text NOT NULL,
  provider_order_id text,
  provider_checkout_id text,
  amount_minor integer NOT NULL,
  currency text NOT NULL,
  interval text NOT NULL,
  status text NOT NULL DEFAULT 'created',
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_attempts_provider_check CHECK (provider IN ('razorpay', 'stripe')),
  CONSTRAINT payment_attempts_status_check CHECK (status IN ('created', 'pending', 'succeeded', 'failed', 'refunded'))
);
CREATE UNIQUE INDEX payment_attempts_provider_order_key ON payment_attempts (provider, provider_order_id) WHERE provider_order_id IS NOT NULL;
CREATE UNIQUE INDEX payment_attempts_provider_checkout_key ON payment_attempts (provider, provider_checkout_id) WHERE provider_checkout_id IS NOT NULL;
CREATE INDEX payment_attempts_org_created_idx ON payment_attempts (organization_id, created_at DESC);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid REFERENCES payment_attempts (id) ON DELETE SET NULL,
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  provider text NOT NULL,
  provider_payment_id text NOT NULL,
  amount_minor integer NOT NULL,
  currency text NOT NULL,
  status text NOT NULL,
  paid_at timestamptz,
  raw_payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_payment_id)
);
CREATE INDEX payments_org_created_idx ON payments (organization_id, created_at DESC);

CREATE TABLE invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  payment_id uuid NOT NULL REFERENCES payments (id) ON DELETE RESTRICT,
  invoice_number text NOT NULL UNIQUE,
  amount_minor integer NOT NULL,
  currency text NOT NULL,
  status text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz,
  raw_payload jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  payment_id uuid NOT NULL REFERENCES payments (id) ON DELETE RESTRICT,
  provider_refund_id text NOT NULL,
  amount_minor integer NOT NULL,
  currency text NOT NULL,
  status text NOT NULL,
  raw_payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_refund_id)
);

CREATE TABLE payment_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  event_id text NOT NULL,
  event_type text,
  payload_hash text NOT NULL,
  status text NOT NULL DEFAULT 'received',
  error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (provider, event_id)
);

-- Down Migration

DROP TABLE payment_webhook_events;
DROP TABLE refunds;
DROP TABLE invoices;
DROP TABLE payments;
DROP TABLE payment_attempts;
