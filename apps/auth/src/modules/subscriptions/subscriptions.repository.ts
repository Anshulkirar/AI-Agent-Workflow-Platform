import type { Queryable } from "@agentflow/db";
import { enqueue } from "../notifications/notifications.repository.js";
import { syncAllowance } from "./allowance.js";

export type PlanRow = {
  code: string;
  name: string;
  description: string;
  monthly_cents: number | null;
  yearly_cents: number | null;
  trial_days: number;
  entitlements: Record<string, number>;
  active: boolean;
  highlights: string[];
  featured: boolean;
};

export type SubscriptionRow = {
  organization_id: string;
  plan_code: string;
  billing_interval: "monthly" | "yearly";
  status: "trialing" | "active" | "past_due" | "canceled" | "expired";
  trial_started_at: Date | null;
  trial_ends_at: Date | null;
  current_period_start: Date;
  current_period_end: Date | null;
  cancel_at: Date | null;
  canceled_at: Date | null;
  provider: "razorpay" | "stripe" | null;
  provider_subscription_id: string | null;
};

export async function findRole(db: Queryable, organizationId: string, userId: string) {
  const { rows } = await db.query<{ role: string }>(
    "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
    [organizationId, userId],
  );
  return rows[0]?.role ?? null;
}

export async function listPlans(db: Queryable) {
  const { rows } = await db.query<PlanRow>(
    `SELECT code, name, description, monthly_cents, yearly_cents, trial_days, entitlements, active, highlights, featured
     FROM subscription_plans WHERE active = true ORDER BY sort_order`,
  );
  return rows;
}

export async function findPlan(db: Queryable, code: string) {
  const { rows } = await db.query<PlanRow>(
    `SELECT code, name, description, monthly_cents, yearly_cents, trial_days, entitlements, active, highlights, featured
     FROM subscription_plans WHERE code = $1 AND active = true`,
    [code],
  );
  return rows[0] ?? null;
}

export async function findSubscription(db: Queryable, organizationId: string) {
  const { rows } = await db.query<SubscriptionRow>(
    `SELECT organization_id, plan_code, billing_interval, status, trial_started_at, trial_ends_at,
            current_period_start, current_period_end, cancel_at, canceled_at, provider, provider_subscription_id
     FROM organization_subscriptions WHERE organization_id = $1`,
    [organizationId],
  );
  return rows[0] ?? null;
}

export async function regionalTaxRule(db: Queryable, countryCode: string) {
  const { rows } = await db.query<{
    country_code: string;
    currency: string;
    tax_name: string;
    tax_rate_bps: number;
    reverse_charge: boolean;
  }>(
    `SELECT country_code,currency,tax_name,tax_rate_bps,reverse_charge
     FROM regional_tax_rules WHERE country_code=$1 AND active=true`,
    [countryCode.toUpperCase()],
  );
  return rows[0] ?? null;
}

export async function regionalPaymentConfig(db: Queryable, countryCode: string) {
  const { rows } = await db.query<{ region_code: string; country_code: string; currency: string; provider: "razorpay" | "stripe" }>(
    `SELECT region_code,country_code,currency,provider FROM regional_payment_config
     WHERE active=true AND ($1='IN' AND region_code='IN' OR $1<> 'IN' AND region_code='GLOBAL')
     LIMIT 1`,
    [countryCode.toUpperCase()],
  );
  return rows[0] ?? null;
}

export async function ensureSubscription(db: Queryable, organizationId: string) {
  await db.query(
    `INSERT INTO organization_subscriptions (organization_id, plan_code)
     VALUES ($1, 'free') ON CONFLICT (organization_id) DO NOTHING`,
    [organizationId],
  );
}

export async function expireSubscription(db: Queryable, organizationId: string) {
  await db.query(
    `UPDATE organization_subscriptions s SET status = 'expired', updated_at = now()
     WHERE s.organization_id = $1 AND subscription_lapsed(s)`,
    [organizationId],
  );
}

export async function lockSubscription(db: Queryable, organizationId: string) {
  await db.query("SELECT 1 FROM organization_subscriptions WHERE organization_id = $1 FOR UPDATE", [organizationId]);
}

/** Plans are ranked by sort_order. */
export async function isDowngrade(db: Queryable, fromCode: string, toCode: string) {
  const { rows } = await db.query<{ lower: boolean }>(
    `SELECT t.sort_order < f.sort_order AS lower FROM subscription_plans f, subscription_plans t
     WHERE f.code = $1 AND t.code = $2`,
    [fromCode, toCode],
  );
  return rows[0]?.lower ?? false;
}

/**
 * For free plans and downgrades only: never extends a period or revives a lapsed subscription.
 * Call inside a transaction, with the subscription locked.
 */
export async function changeSubscription(
  db: Queryable,
  organizationId: string,
  planCode: string,
  interval: "monthly" | "yearly",
) {
  // Settled on the old plan first, so the ledger shows the change from it.
  await syncAllowance(db, organizationId);
  await db.query(
    `UPDATE organization_subscriptions
     SET plan_code = $2, billing_interval = $3,
         status = CASE WHEN $2 = 'free' THEN 'active' ELSE status END,
         trial_ends_at = CASE WHEN $2 = 'free' THEN NULL ELSE trial_ends_at END,
         current_period_end = CASE WHEN $2 = 'free' THEN NULL ELSE current_period_end END,
         cancel_at = CASE WHEN $2 = 'free' THEN NULL ELSE cancel_at END,
         canceled_at = CASE WHEN $2 = 'free' THEN NULL ELSE canceled_at END,
         provider = CASE WHEN $2 = 'free' THEN NULL ELSE provider END,
         provider_subscription_id = CASE WHEN $2 = 'free' THEN NULL ELSE provider_subscription_id END,
         updated_at = now()
     WHERE organization_id = $1`,
    [organizationId, planCode, interval],
  );
  await db.query(
    `INSERT INTO subscription_events (organization_id, plan_code, event_type, billing_interval)
     VALUES ($1, $2, 'plan_changed', $3)`,
    [organizationId, planCode, interval],
  );
  await syncAllowance(db, organizationId);
}

export async function markCanceled(db: Queryable, organizationId: string) {
  await db.query(
    `UPDATE organization_subscriptions
     SET status = 'canceled', cancel_at = COALESCE(current_period_end, now() + interval '30 days'),
         canceled_at = COALESCE(canceled_at, now()), updated_at = now()
     WHERE organization_id = $1`,
    [organizationId],
  );
}

export async function cancelSubscription(db: Queryable, organizationId: string) {
  await markCanceled(db, organizationId);
  await db.query(
    `INSERT INTO subscription_events (organization_id, plan_code, event_type)
     SELECT organization_id, plan_code, 'cancellation_requested' FROM organization_subscriptions WHERE organization_id = $1`,
    [organizationId],
  );
}

export async function reactivateSubscription(db: Queryable, organizationId: string) {
  const { rows } = await db.query(
    `UPDATE organization_subscriptions
     SET status = CASE WHEN trial_ends_at > now() THEN 'trialing' ELSE 'active' END,
         cancel_at = NULL, canceled_at = NULL, updated_at = now()
     WHERE organization_id = $1 AND status = 'canceled'
       AND (current_period_end IS NULL OR current_period_end > now())
       AND (trial_ends_at IS NULL OR trial_ends_at > now())
     RETURNING organization_id`,
    [organizationId],
  );
  return rows.length > 0;
}

export async function createPaymentAttempt(
  db: Queryable,
  values: {
    organizationId: string;
    planCode: string;
    provider: "razorpay" | "stripe";
    providerOrderId?: string;
    providerCheckoutId?: string;
    amountMinor: number;
    currency: string;
    interval: "monthly" | "yearly";
  },
) {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO payment_attempts
       (organization_id, plan_code, provider, provider_order_id, provider_checkout_id, amount_minor, currency, interval)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING id`,
    [
      values.organizationId,
      values.planCode,
      values.provider,
      values.providerOrderId ?? null,
      values.providerCheckoutId ?? null,
      values.amountMinor,
      values.currency,
      values.interval,
    ],
  );
  return rows[0]!.id;
}

export async function setAttemptProviderIds(db: Queryable, id: string, checkoutId: string, taxRateBps: number) {
  await db.query(
    "UPDATE payment_attempts SET provider_checkout_id=$2, tax_rate_bps=$3, updated_at=now() WHERE id=$1",
    [id, checkoutId, taxRateBps],
  );
}

/**
 * Writes a successful charge and its invoice. Returns null if it was already recorded. A charge
 * that failed earlier under the same id (a retried invoice) becomes succeeded.
 */
export async function recordPayment(
  db: Queryable,
  values: {
    attemptId?: string;
    subscriptionId?: string;
    organizationId: string;
    provider: "razorpay" | "stripe";
    providerPaymentId: string;
    amountMinor: number;
    currency: string;
    rawPayload: unknown;
  },
) {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO payments
       (attempt_id, organization_id, provider, provider_payment_id, amount_minor, currency, status, paid_at, raw_payload)
     VALUES (COALESCE($1, (SELECT attempt_id FROM provider_subscriptions WHERE provider=$3 AND provider_subscription_id=$8)),
             $2,$3,$4,$5,$6,'succeeded',now(),$7)
     ON CONFLICT (provider, provider_payment_id) DO UPDATE
       SET status='succeeded', amount_minor=EXCLUDED.amount_minor, paid_at=now(), raw_payload=EXCLUDED.raw_payload
       WHERE payments.status='failed'
     RETURNING id`,
    [
      values.attemptId ?? null,
      values.organizationId,
      values.provider,
      values.providerPaymentId,
      values.amountMinor,
      values.currency,
      JSON.stringify(values.rawPayload),
      values.subscriptionId ?? null,
    ],
  );
  const paymentId = rows[0]?.id;
  if (!paymentId) return null;
  await db.query(
    `INSERT INTO invoices
       (organization_id, payment_id, invoice_number, amount_minor, currency, status)
     VALUES ($1,$2,$3,$4,$5,'paid')
     ON CONFLICT (invoice_number) DO NOTHING`,
    [values.organizationId, paymentId, `AF-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${paymentId.slice(0, 8)}`, values.amountMinor, values.currency],
  );
  return paymentId;
}

export async function recordFailedPayment(
  db: Queryable,
  values: { organizationId: string; provider: string; providerPaymentId: string; amountMinor: number; currency: string; rawPayload: unknown },
) {
  await db.query(
    `INSERT INTO payments (organization_id, provider, provider_payment_id, amount_minor, currency, status, raw_payload)
     VALUES ($1,$2,$3,$4,$5,'failed',$6) ON CONFLICT (provider, provider_payment_id) DO NOTHING`,
    [values.organizationId, values.provider, values.providerPaymentId, values.amountMinor, values.currency, JSON.stringify(values.rawPayload)],
  );
}

export async function findAttemptByOrder(db: Queryable, organizationId: string, provider: string, orderId: string) {
  const { rows } = await db.query<{
    id: string;
    organization_id: string;
    plan_code: string;
    interval: "monthly" | "yearly";
    amount_minor: number;
    currency: string;
    status: string;
  }>(
    `SELECT id, organization_id, plan_code, interval, amount_minor, currency, status
     FROM payment_attempts WHERE ($1='' OR organization_id::text=$1) AND provider=$2 AND (provider_order_id=$3 OR provider_checkout_id=$3)
     LIMIT 1`,
    [organizationId, provider, orderId],
  );
  return rows[0] ?? null;
}

export async function recordSuccessfulPayment(
  db: Queryable,
  values: {
    attemptId: string;
    organizationId: string;
    planCode: string;
    interval: "monthly" | "yearly";
    provider: "razorpay" | "stripe";
    providerPaymentId: string;
    amountMinor: number;
    currency: string;
    rawPayload: unknown;
  },
) {
  const paymentId = await recordPayment(db, values);
  if (!paymentId) return null; // This payment was already processed.
  // One activation per order. The row lock makes concurrent events for the same order wait here.
  const claimed = await db.query(
    "UPDATE payment_attempts SET status='succeeded', updated_at=now() WHERE id=$1 AND organization_id=$2 AND status<>'succeeded' RETURNING id",
    [values.attemptId, values.organizationId],
  );
  if (!claimed.rows.length) return paymentId;
  await ensureSubscription(db, values.organizationId);
  // Same lock order as a plan change: subscription, then credit account.
  await lockSubscription(db, values.organizationId);
  await syncAllowance(db, values.organizationId);
  await db.query(
    `UPDATE organization_subscriptions
     SET plan_code=$2, billing_interval=$3, status='active', trial_ends_at=NULL,
         current_period_start=now(), current_period_end=now() + CASE WHEN $3='yearly' THEN interval '1 year' ELSE interval '1 month' END,
         cancel_at=NULL, canceled_at=NULL, updated_at=now()
     WHERE organization_id=$1`,
    [values.organizationId, values.planCode, values.interval],
  );
  await syncAllowance(db, values.organizationId);
  const recipients = await organizationNotificationRecipients(db, values.organizationId);
  for (const recipient of recipients) {
    await enqueue(db, {
      dedupeKey: `payment_successful:${values.organizationId}:${values.providerPaymentId}`,
      recipientEmail: recipient.email,
      recipientName: recipient.name,
      template: "payment_successful",
      subject: "Payment successful",
      variables: { amount: values.amountMinor / 100, currency: values.currency, providerPaymentId: values.providerPaymentId },
    });
  }
  return paymentId;
}

export async function markPaymentFailure(db: Queryable, organizationId: string, attemptId: string) {
  // A late failure report for an order that has since been paid changes nothing.
  const failed = await db.query(
    "UPDATE payment_attempts SET status='failed', updated_at=now() WHERE id=$1 AND status<>'succeeded' RETURNING id",
    [attemptId],
  );
  if (!failed.rows.length) return;
  await db.query(
    `UPDATE organization_subscriptions SET status='past_due', updated_at=now()
     WHERE organization_id=$1`,
    [organizationId],
  );
  const recipients = await organizationNotificationRecipients(db, organizationId);
  for (const recipient of recipients) await enqueue(db,{
    dedupeKey:`payment_failed:${organizationId}:${attemptId}`,
    recipientEmail:recipient.email,recipientName:recipient.name,
    template:"payment_failed",subject:"Payment failed",variables:{attemptId},
  });
}

export async function paymentHistory(db: Queryable, organizationId: string) {
  const { rows } = await db.query(
    `SELECT p.id, p.provider, p.provider_payment_id, p.amount_minor, p.currency, p.status, p.paid_at,
            i.id AS invoice_id, i.invoice_number
     FROM payments p LEFT JOIN invoices i ON i.payment_id=p.id
     WHERE p.organization_id=$1 ORDER BY p.created_at DESC, p.id`,
    [organizationId],
  );
  return rows;
}

export async function billingDetails(db: Queryable, organizationId: string) {
  const { rows } = await db.query(
    `SELECT organization_id,billing_email,company,address,tax_id,stripe_customer_id,country_code,region,postal_code,timezone,locale,currency,updated_at
     FROM organization_billing_details WHERE organization_id=$1`,
    [organizationId],
  );
  return rows[0] ?? null;
}

export async function saveBillingDetails(
  db: Queryable,
  organizationId: string,
  input: {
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
  },
) {
  await db.query(
    `INSERT INTO organization_billing_details
       (organization_id,billing_email,company,address,tax_id,country_code,region,postal_code,timezone,locale,currency)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (organization_id) DO UPDATE SET
       billing_email=COALESCE(EXCLUDED.billing_email,organization_billing_details.billing_email),
       company=COALESCE(NULLIF(EXCLUDED.company,''),organization_billing_details.company),
       address=COALESCE(NULLIF(EXCLUDED.address,''),organization_billing_details.address),
       tax_id=COALESCE(NULLIF(EXCLUDED.tax_id,''),organization_billing_details.tax_id),
       country_code=COALESCE(EXCLUDED.country_code,organization_billing_details.country_code),
       region=COALESCE(NULLIF(EXCLUDED.region,''),organization_billing_details.region),
       postal_code=COALESCE(NULLIF(EXCLUDED.postal_code,''),organization_billing_details.postal_code),
       timezone=COALESCE(NULLIF(EXCLUDED.timezone,''),organization_billing_details.timezone),
       locale=COALESCE(NULLIF(EXCLUDED.locale,''),organization_billing_details.locale),
       currency=COALESCE(NULLIF(EXCLUDED.currency,''),organization_billing_details.currency),
       updated_at=now()`,
    [
      organizationId,
      input.billingEmail ?? null,
      input.company ?? "",
      input.address ?? "",
      input.taxId ?? "",
      input.countryCode?.toUpperCase() ?? null,
      input.region ?? "",
      input.postalCode ?? "",
      input.timezone ?? "",
      input.locale ?? "",
      input.currency?.toUpperCase() ?? "",
    ],
  );
}

export async function paymentMethods(db: Queryable, organizationId: string) {
  const { rows } = await db.query(
    `SELECT id,provider,provider_method_id,type,brand,last4,exp_month,exp_year,is_default,created_at
     FROM organization_payment_methods WHERE organization_id=$1 ORDER BY is_default DESC,created_at DESC`,
    [organizationId],
  );
  return rows;
}

export async function savePaymentMethod(
  db: Queryable,
  organizationId: string,
  input: { provider: "stripe" | "razorpay"; providerMethodId: string; type?: string; brand?: string; last4?: string; expMonth?: number; expYear?: number },
) {
  await db.query(
    `INSERT INTO organization_payment_methods
       (organization_id,provider,provider_method_id,type,brand,last4,exp_month,exp_year,is_default)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,
       NOT EXISTS (SELECT 1 FROM organization_payment_methods WHERE organization_id=$1))
     ON CONFLICT (provider,provider_method_id) DO UPDATE SET
       brand=EXCLUDED.brand,last4=EXCLUDED.last4,exp_month=EXCLUDED.exp_month,exp_year=EXCLUDED.exp_year`,
    [organizationId, input.provider, input.providerMethodId, input.type ?? "card", input.brand ?? null, input.last4 ?? null, input.expMonth ?? null, input.expYear ?? null],
  );
}

export async function removePaymentMethod(db: Queryable, organizationId: string, methodId: string) {
  await db.query("DELETE FROM organization_payment_methods WHERE id=$1 AND organization_id=$2", [methodId, organizationId]);
}

export async function setDefaultPaymentMethod(db: Queryable, organizationId: string, methodId: string) {
  await db.query("UPDATE organization_payment_methods SET is_default=false WHERE organization_id=$1", [organizationId]);
  await db.query("UPDATE organization_payment_methods SET is_default=true WHERE id=$1 AND organization_id=$2", [methodId, organizationId]);
}

export async function invoiceForDownload(db: Queryable, organizationId: string, invoiceId: string) {
  const { rows } = await db.query(
    `SELECT i.id,i.invoice_number,i.amount_minor,i.currency,i.status,i.issued_at,i.due_at,o.name organization_name,p.provider_payment_id
     FROM invoices i
     JOIN organizations o ON o.id=i.organization_id
     JOIN payments p ON p.id=i.payment_id
     WHERE i.organization_id=$1 AND i.id=$2`,
    [organizationId, invoiceId],
  );
  return rows[0] ?? null;
}

export async function webhookReceived(db: Queryable, provider: string, eventId: string, eventType: string, payloadHash: string) {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO payment_webhook_events (provider,event_id,event_type,payload_hash,status)
     VALUES ($1,$2,$3,$4,'received')
     ON CONFLICT (provider,event_id) DO UPDATE SET status='received', error=NULL
       WHERE payment_webhook_events.status='failed'
     RETURNING id`,
    [provider, eventId, eventType, payloadHash],
  );
  return rows[0]?.id ?? null;
}

export async function webhookProcessed(db: Queryable, provider: string, eventId: string, error?: string) {
  await db.query(
    `UPDATE payment_webhook_events SET status=$3, error=$4, processed_at=now()
     WHERE provider=$1 AND event_id=$2`,
    [provider, eventId, error ? "failed" : "processed", error ?? null],
  );
}

export async function findPayment(db: Queryable, organizationId: string, paymentId: string) {
  const { rows } = await db.query<{ id: string; provider: string; provider_payment_id: string; amount_minor: number; currency: string }>(
    `SELECT id, provider, provider_payment_id, amount_minor, currency FROM payments
     WHERE id=$1 AND organization_id=$2`,
    [paymentId, organizationId],
  );
  return rows[0] ?? null;
}

export async function findPaymentByProviderId(db: Queryable, provider: string, providerPaymentId: string) {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM payments WHERE provider=$1 AND provider_payment_id=$2`,
    [provider, providerPaymentId],
  );
  return rows[0] ?? null;
}

export async function recordRefund(
  db: Queryable,
  values: { organizationId: string; paymentId: string; providerRefundId: string; amountMinor: number; currency: string; rawPayload: unknown },
) {
  await db.query(
    `INSERT INTO refunds
       (organization_id,payment_id,provider_refund_id,amount_minor,currency,status,raw_payload)
     VALUES ($1,$2,$3,$4,$5,'succeeded',$6)
     ON CONFLICT (provider_refund_id) DO NOTHING`,
    [values.organizationId, values.paymentId, values.providerRefundId, values.amountMinor, values.currency, JSON.stringify(values.rawPayload)],
  );
}

export async function organizationNotificationRecipients(db: Queryable, organizationId: string) {
  const { rows } = await db.query<{ email: string; name: string }>(
    `SELECT u.email,u.name
     FROM memberships m JOIN users u ON u.id=m.user_id
     WHERE m.organization_id=$1 AND m.role IN ('owner','admin')`,
    [organizationId],
  );
  return rows;
}
