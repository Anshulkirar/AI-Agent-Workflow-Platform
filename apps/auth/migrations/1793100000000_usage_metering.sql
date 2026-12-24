-- Up Migration

CREATE TABLE usage_accounts (
  organization_id uuid PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL DEFAULT date_trunc('month', now()),
  period_end timestamptz NOT NULL DEFAULT date_trunc('month', now()) + interval '1 month',
  plan_credits integer NOT NULL DEFAULT 0,
  purchased_credits integer NOT NULL DEFAULT 0,
  balance_credits integer NOT NULL DEFAULT 0,
  low_credit_threshold integer NOT NULL DEFAULT 50,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE usage_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  category text NOT NULL,
  credits integer NOT NULL,
  balance_after integer NOT NULL,
  description text NOT NULL DEFAULT '',
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key),
  CONSTRAINT usage_ledger_category_check CHECK (category IN (
    'workflow_execution','ai_tokens','agent_execution','tool_call','knowledge_storage','document_processing','api_request','credit_purchase','credit_adjustment'
  )),
  CONSTRAINT usage_ledger_credits_nonzero CHECK (credits <> 0)
);
CREATE INDEX usage_ledger_org_created_idx ON usage_ledger (organization_id, created_at DESC);

CREATE TABLE credit_purchases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  credits integer NOT NULL CHECK (credits > 0),
  amount_minor integer,
  currency text,
  provider text,
  provider_payment_id text,
  status text NOT NULL DEFAULT 'created',
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO usage_accounts (
  organization_id, plan_credits, balance_credits, low_credit_threshold
)
SELECT o.id,
       COALESCE((p.entitlements->>'executions')::integer, 0),
       COALESCE((p.entitlements->>'executions')::integer, 0),
       GREATEST(1, COALESCE((p.entitlements->>'executions')::integer, 0) / 10)
FROM organizations o
JOIN organization_subscriptions s ON s.organization_id=o.id
JOIN subscription_plans p ON p.code=s.plan_code
ON CONFLICT (organization_id) DO NOTHING;

-- Down Migration
DROP TABLE credit_purchases;
DROP TABLE usage_ledger;
DROP TABLE usage_accounts;
