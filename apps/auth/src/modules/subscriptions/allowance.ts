import type { Queryable } from "@agentflow/db";

/** Stands in for the -1 ("unlimited") plan entitlement in the integer credit columns. */
export const UNLIMITED_CREDITS = 2147483647;

/** The plan whose limits apply now: a lapsed subscription is back on free. */
export async function effectivePlan(db: Queryable, organizationId: string) {
  const { rows } = await db.query<{ code: string; name: string; entitlements: Record<string, number> }>(
    `SELECT p.code, p.name, p.entitlements
     FROM organizations o
     LEFT JOIN organization_subscriptions s ON s.organization_id = o.id
     JOIN subscription_plans p ON p.code = CASE
       WHEN s.organization_id IS NULL OR subscription_lapsed(s) THEN 'free'
       ELSE s.plan_code END
     WHERE o.id = $1`,
    [organizationId],
  );
  return rows[0] ?? null;
}

export type UsageAccount = {
  organization_id: string;
  period_start: Date;
  period_end: Date;
  plan_credits: number;
  /** Plan credits spent this month; survives plan changes, so switching plans never hands them back. */
  plan_credits_used: number;
  /** Bought and not yet spent. */
  purchased_credits: number;
  balance_credits: number;
  low_credit_threshold: number;
};

/**
 * Brings an organization's credit account in line with the month and the plan it is on now, and
 * records any change in the ledger. Calling it again changes nothing, so no allowance is granted
 * twice. Must run inside a transaction: it holds the account row lock until commit.
 *
 * - Each calendar month starts with the plan's full allowance. Unused plan credits expire;
 *   unused purchased credits carry over.
 * - Plan credits are spent before purchased ones.
 * - A plan change applies at once: the month's allowance becomes the new plan's, less what has
 *   already been spent from it (never below zero). Purchased credits are untouched.
 * - A lapsed subscription gets the free allowance.
 */
export async function syncAllowance(tx: Queryable, organizationId: string): Promise<UsageAccount | null> {
  // A new account starts with an already-ended period, so its first grant is an ordinary monthly one.
  await tx.query(
    `INSERT INTO usage_accounts (organization_id, period_end)
     SELECT organization_id, date_trunc('month', now()) FROM organization_subscriptions WHERE organization_id=$1
     ON CONFLICT (organization_id) DO NOTHING`,
    [organizationId],
  );
  const account = (
    await tx.query<UsageAccount & { month_ended: boolean }>(
      "SELECT *, period_end <= now() AS month_ended FROM usage_accounts WHERE organization_id=$1 FOR UPDATE",
      [organizationId],
    )
  ).rows[0];
  if (!account) return null;

  // Read after taking the lock, so a plan change that just committed is seen.
  const plan = await effectivePlan(tx, organizationId);
  if (!plan) return account;
  const executions = Number(plan.entitlements.executions);

  const planCredits = executions < 0 ? UNLIMITED_CREDITS : executions;
  if (!account.month_ended && planCredits === account.plan_credits) return account;

  const used = account.month_ended ? 0 : account.plan_credits_used;
  // Spending only ever lowers the balance, so this holds even if the columns were edited by hand.
  const purchased = Math.min(account.purchased_credits, account.balance_credits);
  const balance = Math.min(UNLIMITED_CREDITS, Math.max(0, planCredits - used) + purchased);

  const { rows } = await tx.query<UsageAccount>(
    `UPDATE usage_accounts SET
       period_start = CASE WHEN $2 THEN date_trunc('month', now()) ELSE period_start END,
       period_end = CASE WHEN $2 THEN date_trunc('month', now()) + interval '1 month' ELSE period_end END,
       plan_credits=$3, plan_credits_used=$4, purchased_credits=$5, balance_credits=$6,
       low_credit_threshold=$7, updated_at=now()
     WHERE organization_id=$1 RETURNING *`,
    [organizationId, account.month_ended, planCredits, used, purchased, balance, Math.max(1, Math.floor(planCredits / 10))],
  );
  const updated = rows[0]!;

  // One monthly grant per month is also enforced by the ledger's unique idempotency key.
  await tx.query(
    `INSERT INTO usage_ledger (organization_id, idempotency_key, category, credits, balance_after, description, metadata)
     VALUES ($1, COALESCE($2, 'plan-change:' || gen_random_uuid()), $3, $4, $5, $6, $7)`,
    [
      organizationId,
      account.month_ended ? `allowance:${updated.period_start.toISOString()}` : null,
      account.month_ended ? "monthly_allowance" : "plan_change",
      balance - account.balance_credits,
      balance,
      account.month_ended ? "Monthly plan allowance" : "Plan allowance changed",
      JSON.stringify({ planCode: plan.code, planCredits, previousPlanCredits: account.plan_credits }),
    ],
  );
  return updated;
}
