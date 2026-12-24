-- Up Migration

ALTER TABLE usage_accounts ADD COLUMN plan_credits_used integer NOT NULL DEFAULT 0;
-- purchased_credits now means "bought and not yet spent", with plan credits spent first.
UPDATE usage_accounts SET
  plan_credits_used = GREATEST(0, plan_credits - (balance_credits - LEAST(purchased_credits, balance_credits))),
  purchased_credits = LEAST(purchased_credits, balance_credits);

ALTER TABLE usage_ledger DROP CONSTRAINT usage_ledger_category_check;
ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_category_check CHECK (category IN (
  'workflow_execution','ai_tokens','agent_execution','tool_call','knowledge_storage','document_processing','api_request','credit_purchase','credit_adjustment',
  'monthly_allowance','plan_change'
));
-- A grant or plan change can leave the balance where it was and still belongs in the history.
ALTER TABLE usage_ledger DROP CONSTRAINT usage_ledger_credits_nonzero;
ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_credits_nonzero
  CHECK (credits <> 0 OR category IN ('monthly_allowance','plan_change'));
-- Entries written by one transaction keep their order.
ALTER TABLE usage_ledger ALTER COLUMN created_at SET DEFAULT clock_timestamp();

-- Down Migration
ALTER TABLE usage_ledger ALTER COLUMN created_at SET DEFAULT now();
DELETE FROM usage_ledger WHERE category IN ('monthly_allowance','plan_change');
ALTER TABLE usage_ledger DROP CONSTRAINT usage_ledger_credits_nonzero;
ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_credits_nonzero CHECK (credits <> 0);
ALTER TABLE usage_ledger DROP CONSTRAINT usage_ledger_category_check;
ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_category_check CHECK (category IN (
  'workflow_execution','ai_tokens','agent_execution','tool_call','knowledge_storage','document_processing','api_request','credit_purchase','credit_adjustment'
));
ALTER TABLE usage_accounts DROP COLUMN plan_credits_used;
