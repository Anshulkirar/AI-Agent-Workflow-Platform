// What a verified provider event does to a subscription. Every function runs inside the webhook's
// transaction and locks the organization's subscription first, so events for one organization queue.
import type { Queryable } from "@agentflow/db";
import { enqueue } from "../notifications/notifications.repository.js";
import { syncAllowance } from "./allowance.js";
import type { Interval, Provider } from "./provider-api.js";
import * as repository from "./subscriptions.repository.js";

export type ProviderSubscription = {
  provider: Provider;
  provider_subscription_id: string;
  organization_id: string;
  plan_code: string;
  billing_interval: Interval;
  amount_minor: number;
  currency: string;
  tax_rate_bps: number;
  last_paid_at: Date | null;
  last_event_at: Date | null;
  superseded_at: Date | null;
  ended_at: Date | null;
};

export async function findSubscriptionRecord(db: Queryable, provider: Provider, id: string) {
  const { rows } = await db.query<ProviderSubscription>(
    "SELECT * FROM provider_subscriptions WHERE provider=$1 AND provider_subscription_id=$2",
    [provider, id],
  );
  return rows[0] ?? null;
}

/** Creates the record for a subscription from the checkout that asked for it. */
export async function registerFromAttempt(db: Queryable, provider: Provider, id: string, attemptId: string) {
  await db.query(
    `INSERT INTO provider_subscriptions
       (provider, provider_subscription_id, organization_id, attempt_id, plan_code, billing_interval, amount_minor, currency, tax_rate_bps)
     SELECT provider, $2, organization_id, id, plan_code, interval, amount_minor, currency, tax_rate_bps
     FROM payment_attempts WHERE id::text=$3 AND provider=$1
     ON CONFLICT DO NOTHING`,
    [provider, id, attemptId],
  );
  return findSubscriptionRecord(db, provider, id);
}

/** Takes the lock, then reads the record again: another event may just have changed it. */
async function locked(db: Queryable, record: ProviderSubscription) {
  await repository.ensureSubscription(db, record.organization_id);
  await repository.lockSubscription(db, record.organization_id);
  return {
    record: (await findSubscriptionRecord(db, record.provider, record.provider_subscription_id))!,
    subscription: (await repository.findSubscription(db, record.organization_id))!,
  };
}

const isCurrent = (
  subscription: { provider: string | null; provider_subscription_id: string | null },
  record: ProviderSubscription,
) => subscription.provider === record.provider && subscription.provider_subscription_id === record.provider_subscription_id;

async function notify(db: Queryable, organizationId: string, template: string, subject: string, key: string, variables: object) {
  for (const recipient of await repository.organizationNotificationRecipients(db, organizationId)) {
    await enqueue(db, {
      dedupeKey: `${template}:${organizationId}:${key}`,
      recipientEmail: recipient.email,
      recipientName: recipient.name,
      template,
      subject,
      variables,
    });
  }
}

/** A charge succeeded: record it, and on the first one or a renewal, put the plan in force. */
export async function applyPayment(
  db: Queryable,
  found: ProviderSubscription,
  payment: { paymentId: string; amountMinor: number; currency: string; periodStart: Date; periodEnd: Date; occurredAt: Date; raw: unknown },
) {
  const { record, subscription } = await locked(db, found);
  const recorded = await repository.recordPayment(db, {
    organizationId: record.organization_id,
    subscriptionId: record.provider_subscription_id,
    provider: record.provider,
    providerPaymentId: payment.paymentId,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    rawPayload: payment.raw,
  });
  if (!recorded) return;

  // Money for a subscription that was replaced or has ended is kept on record, and changes no plan.
  if (record.superseded_at || record.ended_at) return;
  if (record.last_paid_at && payment.occurredAt < record.last_paid_at) return;

  if (subscription.provider_subscription_id && !isCurrent(subscription, record)) {
    await db.query(
      `UPDATE provider_subscriptions SET superseded_at=now()
       WHERE provider=$1 AND provider_subscription_id=$2 AND ended_at IS NULL`,
      [subscription.provider, subscription.provider_subscription_id],
    );
  }
  await db.query(
    "UPDATE provider_subscriptions SET last_paid_at=$3 WHERE provider=$1 AND provider_subscription_id=$2",
    [record.provider, record.provider_subscription_id, payment.occurredAt],
  );
  await db.query(
    "UPDATE payment_attempts SET status='succeeded', updated_at=now() WHERE organization_id=$1 AND id = (SELECT attempt_id FROM provider_subscriptions WHERE provider=$2 AND provider_subscription_id=$3)",
    [record.organization_id, record.provider, record.provider_subscription_id],
  );

  // Settled on the old plan first, so the ledger shows the change from it.
  await syncAllowance(db, record.organization_id);
  await db.query(
    `UPDATE organization_subscriptions
     SET plan_code=$2, billing_interval=$3, provider=$4, provider_subscription_id=$5,
         status = CASE WHEN status='canceled' AND provider_subscription_id=$5 THEN 'canceled' ELSE 'active' END,
         cancel_at = CASE WHEN status='canceled' AND provider_subscription_id=$5 THEN cancel_at END,
         canceled_at = CASE WHEN status='canceled' AND provider_subscription_id=$5 THEN canceled_at END,
         current_period_start=$6, current_period_end=$7, trial_ends_at=NULL, updated_at=now()
     WHERE organization_id=$1`,
    [record.organization_id, record.plan_code, record.billing_interval, record.provider, record.provider_subscription_id, payment.periodStart, payment.periodEnd],
  );
  await syncAllowance(db, record.organization_id);
  await notify(db, record.organization_id, "payment_successful", "Payment successful", payment.paymentId, {
    amount: payment.amountMinor / 100,
    currency: payment.currency,
    providerPaymentId: payment.paymentId,
  });
}

/**
 * A charge failed. The plan stays while the provider retries; if it never succeeds, the period
 * runs out. `paymentId` is set when the provider names what failed, and then it appears in history.
 */
export async function applyPaymentFailure(
  db: Queryable,
  found: ProviderSubscription,
  failure: { paymentId?: string; amountMinor?: number; key: string; occurredAt: Date; raw: unknown },
) {
  const { record, subscription } = await locked(db, found);
  if (record.ended_at || record.superseded_at) return;
  // Delivered late: a newer charge has already succeeded.
  if (record.last_paid_at && failure.occurredAt <= record.last_paid_at) return;
  if (failure.paymentId) {
    await repository.recordFailedPayment(db, {
      organizationId: record.organization_id,
      provider: record.provider,
      providerPaymentId: failure.paymentId,
      amountMinor: failure.amountMinor ?? record.amount_minor,
      currency: record.currency,
      rawPayload: failure.raw,
    });
  }
  // A first charge that fails leaves the organization on whatever it had.
  if (!isCurrent(subscription, record)) return;
  await db.query(
    "UPDATE organization_subscriptions SET status='past_due', updated_at=now() WHERE organization_id=$1 AND status='active'",
    [record.organization_id],
  );
  await notify(db, record.organization_id, "payment_failed", "Payment failed", failure.key, {});
}

/** Cancellation scheduled or withdrawn at the provider (its dashboard or billing portal too). */
export async function applyCancelSchedule(db: Queryable, found: ProviderSubscription, cancelAtPeriodEnd: boolean, occurredAt: Date) {
  const { record, subscription } = await locked(db, found);
  if (record.ended_at || (record.last_event_at && occurredAt < record.last_event_at)) return;
  await db.query(
    "UPDATE provider_subscriptions SET last_event_at=$3 WHERE provider=$1 AND provider_subscription_id=$2",
    [record.provider, record.provider_subscription_id, occurredAt],
  );
  if (!isCurrent(subscription, record)) return;
  if (cancelAtPeriodEnd) await repository.markCanceled(db, record.organization_id);
  else if (subscription.status === "canceled") await repository.reactivateSubscription(db, record.organization_id);
}

/**
 * The subscription is over at the provider. `completed` means it ran its full course, so what was
 * paid for stays until the period ends; otherwise access stops now.
 */
export async function applyEnded(db: Queryable, found: ProviderSubscription, completed = false) {
  const { record, subscription } = await locked(db, found);
  if (record.ended_at) return;
  await db.query(
    "UPDATE provider_subscriptions SET ended_at=now() WHERE provider=$1 AND provider_subscription_id=$2",
    [record.provider, record.provider_subscription_id],
  );
  if (!isCurrent(subscription, record)) return;
  await syncAllowance(db, record.organization_id);
  if (completed) await repository.markCanceled(db, record.organization_id);
  else {
    await db.query(
      `UPDATE organization_subscriptions
       SET status='expired', canceled_at=COALESCE(canceled_at, now()), updated_at=now() WHERE organization_id=$1`,
      [record.organization_id],
    );
  }
  await syncAllowance(db, record.organization_id);
  await notify(db, record.organization_id, "subscription_cancelled", "Subscription ended", record.provider_subscription_id, {});
}
