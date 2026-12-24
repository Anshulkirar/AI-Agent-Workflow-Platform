// Reads each provider's event shape and hands the facts to recurring.ts. Signatures are already verified.
import type { Pool, Queryable } from "@agentflow/db";
import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config.js";
import { cancelAtProvider, type Provider } from "./provider-api.js";
import {
  applyCancelSchedule,
  applyEnded,
  applyPayment,
  applyPaymentFailure,
  findSubscriptionRecord,
  registerFromAttempt,
} from "./recurring.js";

const at = (seconds: number) => new Date(seconds * 1000);

export type StripeEvent = {
  id: string;
  type: string;
  created: number;
  data: {
    object: {
      id: string;
      mode?: string;
      subscription?: string | null;
      metadata?: Record<string, string>;
      billing_reason?: string;
      amount_paid?: number;
      amount_due?: number;
      currency?: string;
      cancel_at_period_end?: boolean;
      cancel_at?: number | null;
      status?: string;
      parent?: { subscription_details?: { subscription?: string; metadata?: Record<string, string> } | null } | null;
      lines?: { data: Array<{ period: { start: number; end: number } }> };
    };
  };
};

/** Returns the organization the event belongs to, or undefined if it isn't about a subscription of ours. */
export async function handleStripeSubscriptionEvent(db: Queryable, event: StripeEvent, log: FastifyBaseLogger) {
  const object = event.data.object;

  if (event.type === "checkout.session.completed" && object.mode === "subscription" && object.subscription) {
    // Only links the subscription to the checkout. Nothing is granted until an invoice is paid.
    const { rows } = await db.query<{ id: string }>(
      "SELECT id FROM payment_attempts WHERE provider='stripe' AND provider_checkout_id=$1",
      [object.id],
    );
    if (!rows[0]) return undefined;
    return (await registerFromAttempt(db, "stripe", object.subscription, rows[0].id))?.organization_id;
  }

  if (event.type === "invoice.paid" || event.type === "invoice.payment_failed") {
    const details = object.parent?.subscription_details;
    if (!details?.subscription) return undefined;
    const record =
      (await findSubscriptionRecord(db, "stripe", details.subscription)) ??
      (await registerFromAttempt(db, "stripe", details.subscription, details.metadata?.attempt_id ?? ""));
    if (!record) return undefined;
    if (event.type === "invoice.payment_failed") {
      await applyPaymentFailure(db, record, {
        paymentId: object.id, amountMinor: object.amount_due, key: object.id, occurredAt: at(event.created), raw: event,
      });
    } else if (object.billing_reason === "subscription_create" || object.billing_reason === "subscription_cycle") {
      const period = object.lines?.data[0]?.period;
      // Only the price this checkout or downgrade set buys the plan.
      if (!period || object.amount_paid !== record.amount_minor || object.currency?.toUpperCase() !== record.currency) {
        log.warn({ invoice: object.id }, "stripe invoice does not match the expected price; ignored");
      } else {
        await applyPayment(db, record, {
          paymentId: object.id,
          amountMinor: object.amount_paid,
          currency: record.currency,
          periodStart: at(period.start),
          periodEnd: at(period.end),
          occurredAt: at(event.created),
          raw: event,
        });
      }
    }
    return record.organization_id;
  }

  if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    const record =
      (await findSubscriptionRecord(db, "stripe", object.id)) ??
      (await registerFromAttempt(db, "stripe", object.id, object.metadata?.attempt_id ?? ""));
    if (!record) return undefined;
    if (event.type === "customer.subscription.deleted") await applyEnded(db, record);
    else await applyCancelSchedule(db, record, Boolean(object.cancel_at_period_end || object.cancel_at), at(event.created));
    return record.organization_id;
  }
  return undefined;
}

export type RazorpayEvent = {
  event: string;
  created_at: number;
  payload: {
    subscription?: { entity: { id: string; plan_id: string; current_start: number | null; current_end: number | null } };
    payment?: { entity: { id: string; amount: number; currency: string; status: string } };
  };
};

export async function handleRazorpaySubscriptionEvent(db: Queryable, event: RazorpayEvent, log: FastifyBaseLogger) {
  const subscription = event.payload.subscription!.entity;
  // Recorded at checkout, so an unknown id isn't ours.
  const record = await findSubscriptionRecord(db, "razorpay", subscription.id);
  if (!record) return undefined;
  const payment = event.payload.payment?.entity;

  if (event.event === "subscription.charged" && payment?.status === "captured") {
    // The plan Razorpay actually charged: it differs from the checkout's after a downgrade.
    const { rows } = await db.query<{ plan_code: string; billing_interval: string; amount_minor: number; currency: string }>(
      "SELECT plan_code, billing_interval, amount_minor, currency FROM razorpay_plans WHERE provider_plan_id=$1",
      [subscription.plan_id],
    );
    const plan = rows[0];
    if (!plan || payment.amount !== plan.amount_minor || payment.currency !== plan.currency || !subscription.current_start || !subscription.current_end) {
      log.warn({ payment: payment.id }, "razorpay charge does not match the expected price; ignored");
    } else {
      await db.query(
        `UPDATE provider_subscriptions SET plan_code=$2, billing_interval=$3, amount_minor=$4
         WHERE provider='razorpay' AND provider_subscription_id=$1`,
        [subscription.id, plan.plan_code, plan.billing_interval, plan.amount_minor],
      );
      await applyPayment(db, record, {
        paymentId: payment.id,
        amountMinor: payment.amount,
        currency: payment.currency,
        periodStart: at(subscription.current_start),
        periodEnd: at(subscription.current_end),
        occurredAt: at(event.created_at),
        raw: event,
      });
    }
  } else if (event.event === "subscription.pending" || event.event === "subscription.halted") {
    await applyPaymentFailure(db, record, { key: `${subscription.id}:${event.created_at}`, occurredAt: at(event.created_at), raw: event });
  } else if (event.event === "subscription.cancelled") {
    await applyEnded(db, record);
  } else if (event.event === "subscription.completed") {
    await applyEnded(db, record, true);
  }
  return record.organization_id;
}

/**
 * Cancels, at the provider, subscriptions another one has replaced, so nobody is charged twice.
 * Runs after the event is committed; a failure is retried on the organization's next event.
 */
export async function cancelSuperseded(db: Pool, config: Config, organizationId: string, log: FastifyBaseLogger) {
  const { rows } = await db.query<{ provider: Provider; provider_subscription_id: string }>(
    `SELECT provider, provider_subscription_id FROM provider_subscriptions
     WHERE organization_id=$1 AND superseded_at IS NOT NULL AND ended_at IS NULL`,
    [organizationId],
  );
  for (const old of rows) {
    try {
      await cancelAtProvider(config, old.provider, old.provider_subscription_id, false);
      await db.query(
        "UPDATE provider_subscriptions SET ended_at=now() WHERE provider=$1 AND provider_subscription_id=$2",
        [old.provider, old.provider_subscription_id],
      );
    } catch (error) {
      log.error({ err: error, subscription: old.provider_subscription_id }, "could not cancel a replaced subscription");
    }
  }
}
