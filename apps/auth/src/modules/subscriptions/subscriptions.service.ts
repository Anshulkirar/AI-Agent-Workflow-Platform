import { withTransaction, type Pool } from "@agentflow/db";
import type { Config } from "../../config.js";
import { AppError } from "../../errors.js";
import * as repository from "./subscriptions.repository.js";
import {
  verifyRazorpaySubscriptionSignature,
  createRazorpayRefund,
  createStripeRefund,
  createStripeSetupIntent,
  retrieveStripeSetupIntent,
  retrieveStripePaymentMethod,
} from "./payment-providers.js";
import {
  cancelAtProvider,
  changeStripePrice,
  createRazorpayPlan,
  createRazorpaySubscription,
  createStripeSubscriptionCheckout,
  razorpayApi,
  resumeStripeSubscription,
  stripeIntentForInvoice,
  type Interval,
} from "./provider-api.js";
import { effectivePlan } from "./allowance.js";
import { chargeFor, priceList, regionFor } from "./pricing.js";
import { findSubscriptionRecord, registerFromAttempt } from "./recurring.js";
import { enqueue } from "../notifications/notifications.repository.js";

const forbidden = () => new AppError(403, "FORBIDDEN", "You do not have permission to manage billing.");
const notFound = () => new AppError(404, "NOT_FOUND", "Organization or subscription not found.");

export function createSubscriptionsService(db: Pool, config: Config) {
  async function notifyOrganization(organizationId: string, template: string, subject: string, dedupeSuffix: string, variables: unknown) {
    const recipients = await repository.organizationNotificationRecipients(db, organizationId);
    for (const recipient of recipients) {
      await enqueue(db, {
        dedupeKey: `${template}:${organizationId}:${dedupeSuffix}`,
        recipientEmail: recipient.email,
        recipientName: recipient.name,
        template,
        subject,
        variables,
      });
    }
  }
  async function requireManager(userId: string, organizationId: string) {
    const role = await repository.findRole(db, organizationId, userId);
    if (!role) throw notFound();
    if (!["owner", "admin"].includes(role)) throw forbidden();
  }

  async function requireMember(userId: string, organizationId: string) {
    const role = await repository.findRole(db, organizationId, userId);
    if (!role) throw notFound();
  }

  async function refresh(userId: string, organizationId: string) {
    await requireMember(userId, organizationId);
    await repository.ensureSubscription(db, organizationId);
    await repository.expireSubscription(db, organizationId);
  }

  /** The Razorpay plan object for this price, created the first time it is needed. */
  async function razorpayPlan(planCode: string, interval: Interval, amountMinor: number) {
    const find = () =>
      db.query<{ provider_plan_id: string }>(
        "SELECT provider_plan_id FROM razorpay_plans WHERE plan_code=$1 AND billing_interval=$2 AND amount_minor=$3 AND currency='INR'",
        [planCode, interval, amountMinor],
      );
    const existing = (await find()).rows[0];
    if (existing) return existing.provider_plan_id;
    const id = await createRazorpayPlan(config, { planCode, interval, amountMinor });
    await db.query(
      "INSERT INTO razorpay_plans (provider_plan_id, plan_code, billing_interval, amount_minor, currency) VALUES ($1,$2,$3,$4,'INR') ON CONFLICT DO NOTHING",
      [id, planCode, interval, amountMinor],
    );
    return (await find()).rows[0]!.provider_plan_id;
  }

  /** The provider subscription currently paying for the plan, if any. */
  async function billed(organizationId: string) {
    const subscription = await repository.findSubscription(db, organizationId);
    if (!subscription?.provider || !subscription.provider_subscription_id) return null;
    const record = await findSubscriptionRecord(db, subscription.provider, subscription.provider_subscription_id);
    return record && !record.ended_at ? { subscription, record } : null;
  }

  return {
    plans: (country?: string) => priceList(db, config, country),

    current: async (userId: string, organizationId: string) => {
      await refresh(userId, organizationId);
      const subscription = await repository.findSubscription(db, organizationId);
      if (!subscription) throw notFound();
      const plan = await repository.findPlan(db, subscription.plan_code);
      // A subscriber keeps the price they signed up at, so show that rather than today's list price.
      const paying = await billed(organizationId);
      const price = paying ? { amountMinor: paying.record.amount_minor, currency: paying.record.currency } : null;
      return { subscription: serialize(subscription), plan, price };
    },

    entitlements: async (userId: string, organizationId: string) => {
      await refresh(userId, organizationId);
      const subscription = await repository.findSubscription(db, organizationId);
      if (!subscription) throw notFound();
      // The plan in force, which is Free once a subscription lapses.
      const plan = (await effectivePlan(db, organizationId))!;
      return { planCode: plan.code, planName: plan.name, status: subscription.status, entitlements: plan.entitlements };
    },

    // Never grants anything that has not been paid for: paid upgrades happen only in the payment webhooks.
    change: async (userId: string, organizationId: string, planCode: string, interval: "monthly" | "yearly") => {
      await requireManager(userId, organizationId);
      await repository.ensureSubscription(db, organizationId);
      const plan = await repository.findPlan(db, planCode);
      if (!plan) throw notFound();
      if (planCode === "enterprise" && plan.monthly_cents === null) {
        throw new AppError(409, "CONFLICT", "Enterprise plans require sales-assisted setup.");
      }

      await repository.expireSubscription(db, organizationId);
      const paying = await billed(organizationId);
      if (paying) {
        const { record, subscription } = paying;
        if (planCode === "free") {
          await cancelAtProvider(config, record.provider, record.provider_subscription_id, false);
          await db.query(
            "UPDATE provider_subscriptions SET ended_at=now() WHERE provider=$1 AND provider_subscription_id=$2",
            [record.provider, record.provider_subscription_id],
          );
        } else if (subscription.status === "active" && planCode !== subscription.plan_code && (await repository.isDowngrade(db, subscription.plan_code, planCode))) {
          const amountMinor = chargeFor(config, plan, subscription.billing_interval, { provider: record.provider, taxRateBps: record.tax_rate_bps })!;
          const input = { planCode, interval: subscription.billing_interval };
          if (record.provider === "stripe") {
            await changeStripePrice(config, record.provider_subscription_id, { ...input, amountMinor });
          } else {
            await razorpayApi(config, "PATCH", `/subscriptions/${encodeURIComponent(record.provider_subscription_id)}`, {
              plan_id: await razorpayPlan(planCode, input.interval, amountMinor),
              schedule_change_at: "cycle_end",
            });
          }
          await db.query(
            "UPDATE provider_subscriptions SET plan_code=$3, amount_minor=$4 WHERE provider=$1 AND provider_subscription_id=$2",
            [record.provider, record.provider_subscription_id, planCode, amountMinor],
          );
        }
      }

      const changed = await withTransaction(db, async (tx) => {
        // Locked so that two concurrent requests cannot combine into an unpaid plan.
        await repository.lockSubscription(tx, organizationId);
        await repository.expireSubscription(tx, organizationId);
        const existing = (await repository.findSubscription(tx, organizationId))!;
        if (planCode === "free") {
          await repository.changeSubscription(tx, organizationId, planCode, interval);
          return true;
        }
        const live = existing.status === "active" || existing.status === "trialing";
        if (live && existing.plan_code === planCode && existing.billing_interval === interval) return false;
        if (!live || !(await repository.isDowngrade(tx, existing.plan_code, planCode))) {
          throw new AppError(402, "PAYMENT_REQUIRED", "This change requires payment. Start a checkout instead.");
        }
        // A downgrade keeps the paid period, billing interval and status already in place.
        await repository.changeSubscription(tx, organizationId, planCode, existing.billing_interval);
        return true;
      });
      if (changed) {
        await notifyOrganization(organizationId, "subscription_activated", `Subscription ${planCode} activated`, `${planCode}:${interval}`, { planCode, interval });
      }
      return (await repository.findSubscription(db, organizationId))!;
    },

    cancel: async (userId: string, organizationId: string) => {
      await requireManager(userId, organizationId);
      const paying = await billed(organizationId);
      // The provider first: showing "canceled" while it keeps charging would be worse than an error.
      if (paying) await cancelAtProvider(config, paying.record.provider, paying.record.provider_subscription_id, true);
      await repository.cancelSubscription(db, organizationId);
      await notifyOrganization(organizationId, "subscription_cancelled", "Subscription cancellation requested", "cancelled", {});
      return repository.findSubscription(db, organizationId);
    },

    reactivate: async (userId: string, organizationId: string) => {
      await requireManager(userId, organizationId);
      const refuse = () => new AppError(409, "CONFLICT", "Only a canceled subscription with time remaining can be reactivated.");
      const paying = await billed(organizationId);
      if (paying) {
        const { status, current_period_end } = paying.subscription;
        if (status !== "canceled" || !current_period_end || current_period_end <= new Date()) throw refuse();
        if (paying.record.provider === "razorpay") {
          throw new AppError(409, "CONFLICT", "Razorpay can't resume a canceled subscription. Choose the plan again to subscribe.");
        }
        await resumeStripeSubscription(config, paying.record.provider_subscription_id);
      }
      if (!(await repository.reactivateSubscription(db, organizationId))) throw refuse();
      await notifyOrganization(organizationId, "subscription_reactivated", "Subscription reactivated", "reactivated", {});
      return repository.findSubscription(db, organizationId);
    },

    checkout: async (
      userId: string,
      organizationId: string,
      input: { planCode: string; interval: "monthly" | "yearly"; country?: string; expectedAmountMinor?: number },
    ) => {
      await requireManager(userId, organizationId);
      const plan = await repository.findPlan(db, input.planCode);
      if (!plan) throw notFound();
      if (input.planCode === "free") throw new AppError(409, "CONFLICT", "Free plans do not require checkout.");
      if (input.planCode === "enterprise") throw new AppError(409, "CONFLICT", "Enterprise plans require sales-assisted setup.");
      const region = await regionFor(db, input.country);
      const { provider, currency, taxRateBps } = region;
      const amountMinor = chargeFor(config, plan, input.interval, region);
      if (amountMinor === null) throw notFound();
      // Never charge something other than what the customer was looking at.
      if (input.expectedAmountMinor !== undefined && input.expectedAmountMinor !== amountMinor) {
        throw new AppError(409, "CONFLICT", "The price has changed. Reload the page to see the current price.");
      }
      await refresh(userId, organizationId);
      const paying = await billed(organizationId);
      // Subscribing again to what is already renewing would charge twice.
      if (paying && paying.subscription.status === "active" && paying.subscription.plan_code === input.planCode && paying.subscription.billing_interval === input.interval) {
        throw new AppError(409, "CONFLICT", "You already have this subscription.");
      }
      const attemptId = await repository.createPaymentAttempt(db, {
        organizationId, planCode: input.planCode, provider, amountMinor, currency, interval: input.interval,
      });

      if (provider === "razorpay") {
        const providerPlanId = await razorpayPlan(input.planCode, input.interval, amountMinor);
        const subscription = await createRazorpaySubscription(config, { providerPlanId, interval: input.interval, organizationId });
        await withTransaction(db, async (tx) => {
          await repository.setAttemptProviderIds(tx, attemptId, subscription.id, taxRateBps);
          await registerFromAttempt(tx, "razorpay", subscription.id, attemptId);
        });
        return { provider, subscriptionId: subscription.id, keyId: config.RAZORPAY_KEY_ID!, amountMinor, currency };
      }
      const session = await createStripeSubscriptionCheckout(config, {
        attemptId, organizationId, planCode: input.planCode, interval: input.interval, amountMinor,
      });
      await repository.setAttemptProviderIds(db, attemptId, session.id, taxRateBps);
      return { provider, checkoutId: session.id, checkoutUrl: session.url, amountMinor, currency };
    },

    verifyRazorpay: async (
      userId: string,
      organizationId: string,
      input: { subscriptionId: string; paymentId: string; signature: string },
    ) => {
      await requireManager(userId, organizationId);
      if (!config.RAZORPAY_KEY_SECRET) throw new Error("Razorpay is not configured.");
      if (!verifyRazorpaySubscriptionSignature(input.paymentId, input.subscriptionId, input.signature, config.RAZORPAY_KEY_SECRET)) {
        throw new AppError(400, "BAD_REQUEST", "Invalid payment signature.");
      }
      const attempt = await repository.findAttemptByOrder(db, organizationId, "razorpay", input.subscriptionId);
      if (!attempt) throw notFound();
      // Reports status only. The signed subscription.charged webhook is what activates the plan.
      return { activated: attempt.status === "succeeded" };
    },

    verifyStripe: async (userId: string, organizationId: string, sessionId: string) => {
      await requireManager(userId, organizationId);
      const attempt = await repository.findAttemptByOrder(db, organizationId, "stripe", sessionId);
      if (!attempt) throw notFound();
      return { activated: attempt.status === "succeeded" };
    },

    history: async (userId: string, organizationId: string) => {
      await requireMember(userId, organizationId);
      return repository.paymentHistory(db, organizationId);
    },

    refund: async (userId: string, organizationId: string, paymentDbId: string, amountMinor?: number) => {
      await requireManager(userId, organizationId);
      const payment = await repository.findPayment(db, organizationId, paymentDbId);
      if (!payment) throw notFound();
      if (amountMinor !== undefined && (amountMinor <= 0 || amountMinor > payment.amount_minor)) {
        throw new AppError(400, "BAD_REQUEST", "Refund amount is invalid.");
      }
      const refund =
        payment.provider === "razorpay"
          ? await createRazorpayRefund(config, payment.provider_payment_id, amountMinor)
          : await createStripeRefund(
              config,
              payment.provider_payment_id.startsWith("in_") ? await stripeIntentForInvoice(config, payment.provider_payment_id) : payment.provider_payment_id,
              amountMinor,
            );
      await repository.recordRefund(db, {
        organizationId,
        paymentId: payment.id,
        providerRefundId: refund.id,
        amountMinor: amountMinor ?? payment.amount_minor,
        currency: payment.currency,
        rawPayload: refund,
      });
      return refund;
    },

    billingDetails: async (userId: string, organizationId: string) => {
      await requireMember(userId, organizationId);
      return repository.billingDetails(db, organizationId);
    },

    saveBillingDetails: async (userId: string, organizationId: string, input: {
      billingEmail?: string;
      company?: string;
      address?: string;
      taxId?: string;
      countryCode?: string;
      region?: string;
      postalCode?: string;
      timezone?: string;
      locale?: string;
      currency?: string;
    }) => {
      await requireManager(userId, organizationId);
      await repository.saveBillingDetails(db, organizationId, input);
      return repository.billingDetails(db, organizationId);
    },

    paymentMethods: async (userId: string, organizationId: string) => {
      await requireMember(userId, organizationId);
      return repository.paymentMethods(db, organizationId);
    },

    createStripePaymentMethodSetup: async (userId: string, organizationId: string) => {
      await requireManager(userId, organizationId);
      return createStripeSetupIntent(config, organizationId);
    },

    verifyStripePaymentMethod: async (userId: string, organizationId: string, setupIntentId: string) => {
      await requireManager(userId, organizationId);
      const intent = await retrieveStripeSetupIntent(config, setupIntentId);
      if (intent.status !== "succeeded" || intent.metadata.organization_id !== organizationId) {
        throw new AppError(400, "BAD_REQUEST", "Stripe payment method setup could not be confirmed.");
      }
      const methodId = typeof intent.payment_method === "string" ? intent.payment_method : intent.payment_method.id;
      const method = await retrieveStripePaymentMethod(config, methodId);
      await repository.savePaymentMethod(db, organizationId, {
        provider: "stripe",
        providerMethodId: method.id,
        type: method.type,
        brand: method.card?.brand,
        last4: method.card?.last4,
        expMonth: method.card?.exp_month,
        expYear: method.card?.exp_year,
      });
      await db.query(
        `INSERT INTO organization_billing_details (organization_id,stripe_customer_id)
         VALUES ($1,$2) ON CONFLICT (organization_id) DO UPDATE SET stripe_customer_id=EXCLUDED.stripe_customer_id`,
        [organizationId, intent.customer],
      );
      return repository.paymentMethods(db, organizationId);
    },

    removePaymentMethod: async (userId: string, organizationId: string, methodId: string) => {
      await requireManager(userId, organizationId);
      await repository.removePaymentMethod(db, organizationId, methodId);
    },

    setDefaultPaymentMethod: async (userId: string, organizationId: string, methodId: string) => {
      await requireManager(userId, organizationId);
      await repository.setDefaultPaymentMethod(db, organizationId, methodId);
    },

    invoice: async (userId: string, organizationId: string, invoiceId: string) => {
      await requireMember(userId, organizationId);
      return repository.invoiceForDownload(db, organizationId, invoiceId);
    },
  };
}

export type SubscriptionsService = ReturnType<typeof createSubscriptionsService>;

function serialize(subscription: NonNullable<Awaited<ReturnType<typeof repository.findSubscription>>>) {
  return {
    ...subscription,
    trial_started_at: subscription.trial_started_at?.toISOString() ?? null,
    trial_ends_at: subscription.trial_ends_at?.toISOString() ?? null,
    current_period_start: subscription.current_period_start.toISOString(),
    current_period_end: subscription.current_period_end?.toISOString() ?? null,
    cancel_at: subscription.cancel_at?.toISOString() ?? null,
    canceled_at: subscription.canceled_at?.toISOString() ?? null,
  };
}
