// Calls to Stripe and Razorpay for recurring subscriptions.
import type { Config } from "../../config.js";
import { AppError } from "../../errors.js";

export type Provider = "razorpay" | "stripe";
export type Interval = "monthly" | "yearly";

const unavailable = (message: string) => new AppError(503, "SERVICE_UNAVAILABLE", message);

async function send<T>(provider: string, url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }).catch(() => {
    throw unavailable(`${provider} could not be reached. Try again shortly.`);
  });
  if (response.ok) return (await response.json()) as T;
  const body = (await response.json().catch(() => null)) as { error?: { message?: string; description?: string } } | null;
  const reason = body?.error?.message ?? body?.error?.description ?? `status ${response.status}`;
  throw unavailable(`${provider} rejected the request: ${reason}`);
}

export function stripeApi<T>(config: Config, method: "GET" | "POST" | "DELETE", path: string, params?: Record<string, string>) {
  if (!config.STRIPE_SECRET_KEY) throw unavailable("Stripe is not configured.");
  return send<T>("Stripe", `https://api.stripe.com/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${config.STRIPE_SECRET_KEY}`,
      ...(params && { "content-type": "application/x-www-form-urlencoded" }),
    },
    ...(params && { body: new URLSearchParams(params) }),
  });
}

export function razorpayApi<T>(config: Config, method: "GET" | "POST" | "PATCH", path: string, body?: object) {
  if (!config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET) throw unavailable("Razorpay is not configured.");
  const credentials = Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString("base64");
  return send<T>("Razorpay", `https://api.razorpay.com/v1${path}`, {
    method,
    headers: { authorization: `Basic ${credentials}`, ...(body && { "content-type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) }),
  });
}

const stripeRecurring = (interval: Interval) => (interval === "yearly" ? "year" : "month");

export async function createStripeSubscriptionCheckout(
  config: Config,
  input: { attemptId: string; organizationId: string; planCode: string; interval: Interval; amountMinor: number },
) {
  if (!config.STRIPE_SUCCESS_URL || !config.STRIPE_CANCEL_URL) throw unavailable("Stripe URLs are not configured.");
  return stripeApi<{ id: string; url: string }>(config, "POST", "/checkout/sessions", {
    mode: "subscription",
    success_url: config.STRIPE_SUCCESS_URL,
    cancel_url: config.STRIPE_CANCEL_URL,
    client_reference_id: input.organizationId,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(input.amountMinor),
    "line_items[0][price_data][recurring][interval]": stripeRecurring(input.interval),
    "line_items[0][price_data][product_data][name]": `AgentFlow ${input.planCode} (${input.interval})`,
    // Copied onto every invoice, which is how a renewal is traced back to the checkout.
    "subscription_data[metadata][attempt_id]": input.attemptId,
    "subscription_data[metadata][organization_id]": input.organizationId,
  });
}

/** The new price applies from the next renewal; nothing is charged or credited now. */
export async function changeStripePrice(
  config: Config,
  subscriptionId: string,
  input: { planCode: string; interval: Interval; amountMinor: number },
) {
  const current = await stripeApi<{ items: { data: Array<{ id: string; price: { product: string } }> } }>(
    config, "GET", `/subscriptions/${encodeURIComponent(subscriptionId)}`,
  );
  const item = current.items.data[0]!;
  await stripeApi(config, "POST", `/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    "items[0][id]": item.id,
    "items[0][price_data][currency]": "usd",
    "items[0][price_data][product]": item.price.product,
    "items[0][price_data][unit_amount]": String(input.amountMinor),
    "items[0][price_data][recurring][interval]": stripeRecurring(input.interval),
    proration_behavior: "none",
  });
}

export async function createRazorpayPlan(
  config: Config,
  input: { planCode: string; interval: Interval; amountMinor: number },
) {
  const plan = await razorpayApi<{ id: string }>(config, "POST", "/plans", {
    period: input.interval,
    interval: 1,
    item: { name: `AgentFlow ${input.planCode} (${input.interval})`, amount: input.amountMinor, currency: "INR" },
  });
  return plan.id;
}

export function createRazorpaySubscription(
  config: Config,
  input: { providerPlanId: string; interval: Interval; organizationId: string },
) {
  return razorpayApi<{ id: string }>(config, "POST", "/subscriptions", {
    plan_id: input.providerPlanId,
    // Razorpay needs an end: ten years of renewals.
    total_count: input.interval === "yearly" ? 10 : 120,
    notes: { organization_id: input.organizationId },
  });
}

/** `atPeriodEnd` keeps access until what was paid for runs out. */
export async function cancelAtProvider(config: Config, provider: Provider, subscriptionId: string, atPeriodEnd: boolean) {
  const id = encodeURIComponent(subscriptionId);
  if (provider === "stripe") {
    if (atPeriodEnd) await stripeApi(config, "POST", `/subscriptions/${id}`, { cancel_at_period_end: "true" });
    else await stripeApi(config, "DELETE", `/subscriptions/${id}`);
  } else {
    await razorpayApi(config, "POST", `/subscriptions/${id}/cancel`, { cancel_at_cycle_end: atPeriodEnd });
  }
}

export const resumeStripeSubscription = (config: Config, subscriptionId: string) =>
  stripeApi(config, "POST", `/subscriptions/${encodeURIComponent(subscriptionId)}`, { cancel_at_period_end: "false" });

/** Refunds are made against a PaymentIntent; a subscription payment is recorded by its invoice. */
export async function stripeIntentForInvoice(config: Config, invoiceId: string) {
  const list = await stripeApi<{ data: Array<{ status: string; payment: { payment_intent?: string } }> }>(
    config, "GET", `/invoice_payments?invoice=${encodeURIComponent(invoiceId)}`,
  );
  const paid = list.data.find((item) => item.status === "paid" && item.payment.payment_intent);
  if (!paid) throw new AppError(409, "CONFLICT", "This payment can't be refunded automatically.");
  return paid.payment.payment_intent!;
}
