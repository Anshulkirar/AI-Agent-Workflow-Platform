-- Up Migration

-- A model call is recorded even when no credits were left to take for it.
ALTER TABLE usage_ledger DROP CONSTRAINT usage_ledger_credits_nonzero;
ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_credits_nonzero
  CHECK (credits <> 0 OR category IN ('monthly_allowance','plan_change','ai_tokens'));

-- Down Migration
DELETE FROM usage_ledger WHERE category = 'ai_tokens' AND credits = 0;
ALTER TABLE usage_ledger DROP CONSTRAINT usage_ledger_credits_nonzero;
ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_credits_nonzero
  CHECK (credits <> 0 OR category IN ('monthly_allowance','plan_change'));
