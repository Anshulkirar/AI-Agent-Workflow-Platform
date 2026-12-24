import { createHmac, timingSafeEqual } from "node:crypto";
import type { Config } from "../../config.js";

export type ProviderSelection = "razorpay" | "stripe";

export function providerFor(country: string | undefined, currency: string | undefined): ProviderSelection {
  if ((country ?? "").toUpperCase() === "IN" && (currency ?? "INR").toUpperCase() === "INR") return "razorpay";
  return "stripe";
}

export function verifyHmacSignature(payload: string | Buffer, secret: string, signature: string) {
  const digest = createHmac("sha256", secret).update(payload).digest();
  const supplied = Buffer.from(signature, "hex");
  return supplied.length === digest.length && timingSafeEqual(supplied, digest);
}

/** Checkout's proof for a subscription: the payment id comes first. */
export function verifyRazorpaySubscriptionSignature(paymentId: string, subscriptionId: string, signature: string, secret: string) {
  return verifyHmacSignature(`${paymentId}|${subscriptionId}`, secret, signature);
}

/** Converts USD cents to INR minor units using integer/rational arithmetic (no floating-point money math). */
export function usdCentsToInrMinor(usdCents: number, decimalRate: string) {
  const [wholePart, fraction = ""] = decimalRate.split(".");
  const whole = wholePart ?? "0";
  const scale = 10n ** BigInt(fraction.length);
  const numerator = BigInt(whole) * scale + (fraction ? BigInt(fraction) : 0n);
  const product = BigInt(usdCents) * numerator;
  const divisor = scale;
  const rounded = (product + divisor / 2n) / divisor;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Converted amount exceeds the supported range.");
  return Number(rounded);
}

export function addTaxMinor(netMinor: number, taxRateBps: number) {
  const tax = (BigInt(netMinor) * BigInt(taxRateBps) + 5000n) / 10000n;
  const total = BigInt(netMinor) + tax;
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Taxed amount exceeds the supported range.");
  return Number(total);
}

export async function razorpayRequest(config: Config, path: string) {
  if (!config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET) throw new Error("Razorpay is not configured.");
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    headers: { authorization: `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString("base64")}` },
  });
  if (!response.ok) throw new Error(`Razorpay request failed (${response.status}).`);
  return response.json();
}

export async function stripeRequest(config: Config, path: string) {
  if (!config.STRIPE_SECRET_KEY) throw new Error("Stripe is not configured.");
  const response = await fetch(`https://api.stripe.com/v1${path}`, {
    headers: { authorization: `Bearer ${config.STRIPE_SECRET_KEY}` },
  });
  if (!response.ok) throw new Error(`Stripe request failed (${response.status}).`);
  return response.json();
}

export async function createRazorpayRefund(config: Config, paymentId: string, amountMinor?: number) {
  if (!config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET) throw new Error("Razorpay is not configured.");
  const body = amountMinor === undefined ? {} : { amount: amountMinor };
  const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refund`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString("base64")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Razorpay refund failed (${response.status}).`);
  return response.json() as Promise<{ id: string; amount: number; status: string }>;
}

export async function createStripeRefund(config: Config, paymentId: string, amountMinor?: number) {
  if (!config.STRIPE_SECRET_KEY) throw new Error("Stripe is not configured.");
  const params = new URLSearchParams({ payment_intent: paymentId });
  if (amountMinor !== undefined) params.set("amount", String(amountMinor));
  const response = await fetch("https://api.stripe.com/v1/refunds", {
    method: "POST",
    headers: { authorization: `Bearer ${config.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded" },
    body: params,
  });
  if (!response.ok) throw new Error(`Stripe refund failed (${response.status}).`);
  return response.json() as Promise<{ id: string; amount: number; status: string }>;
}

export async function createStripeSetupIntent(config: Config, organizationId: string) {
  if (!config.STRIPE_SECRET_KEY) throw new Error("Stripe is not configured.");
  const customerParams = new URLSearchParams();
  customerParams.set("metadata[organization_id]", organizationId);
  const customerResponse = await fetch("https://api.stripe.com/v1/customers", {
    method: "POST",
    headers: { authorization: `Bearer ${config.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded" },
    body: customerParams,
  });
  if (!customerResponse.ok) throw new Error(`Stripe customer creation failed (${customerResponse.status}).`);
  const customer = await customerResponse.json() as { id: string };
  const params = new URLSearchParams({ customer: customer.id, usage: "off_session", "payment_method_types[]": "card" });
  params.set("metadata[organization_id]", organizationId);
  const response = await fetch("https://api.stripe.com/v1/setup_intents", {
    method: "POST",
    headers: { authorization: `Bearer ${config.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded" },
    body: params,
  });
  if (!response.ok) throw new Error(`Stripe setup intent failed (${response.status}).`);
  const intent = await response.json() as { id: string; client_secret: string };
  return { customerId: customer.id, setupIntentId: intent.id, clientSecret: intent.client_secret };
}

export async function retrieveStripeSetupIntent(config: Config, setupIntentId: string) {
  if (!config.STRIPE_SECRET_KEY) throw new Error("Stripe is not configured.");
  const response = await fetch(`https://api.stripe.com/v1/setup_intents/${encodeURIComponent(setupIntentId)}`, {
    headers: { authorization: `Bearer ${config.STRIPE_SECRET_KEY}` },
  });
  if (!response.ok) throw new Error(`Stripe setup intent lookup failed (${response.status}).`);
  return response.json() as Promise<{ id: string; status: string; customer: string; payment_method: string | { id: string }; metadata: Record<string, string> }>;
}

export async function retrieveStripePaymentMethod(config: Config, paymentMethodId: string) {
  if (!config.STRIPE_SECRET_KEY) throw new Error("Stripe is not configured.");
  const response = await fetch(`https://api.stripe.com/v1/payment_methods/${encodeURIComponent(paymentMethodId)}`, {
    headers: { authorization: `Bearer ${config.STRIPE_SECRET_KEY}` },
  });
  if (!response.ok) throw new Error(`Stripe payment method lookup failed (${response.status}).`);
  return response.json() as Promise<{ id: string; type: string; card?: { brand: string; last4: string; exp_month: number; exp_year: number } }>;
}

