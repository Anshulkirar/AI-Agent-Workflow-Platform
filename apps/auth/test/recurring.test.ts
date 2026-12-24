import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { register, sessionCookie, setupTestApp, withSession } from "./helpers.js";

const STRIPE_SECRET = "stripe-test-webhook-secret";
const RAZORPAY_SECRET = "razorpay-test-webhook-secret";
const KEY_SECRET = "razorpay-test-key-secret";

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let token: string;
let orgId: string;
/** What was sent to the providers: "POST /v1/subscriptions/sub_1" and the body. */
let calls: { call: string; body: string }[];
let providerDown: boolean;
let sessions: number;

beforeAll(async () => {
  ctx = await setupTestApp({
    STRIPE_SECRET_KEY: "sk_test_x",
    STRIPE_WEBHOOK_SECRET: STRIPE_SECRET,
    STRIPE_SUCCESS_URL: "http://localhost:3000/settings/billing?payment=success",
    STRIPE_CANCEL_URL: "http://localhost:3000/settings/billing",
    RAZORPAY_KEY_ID: "rzp_test_x",
    RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: RAZORPAY_SECRET,
  });
});
afterAll(() => ctx.close());
afterEach(() => vi.unstubAllGlobals());

beforeEach(async () => {
  await ctx.reset();
  await ctx.db.query("TRUNCATE payment_webhook_events, razorpay_plans");
  const response = await register(ctx.app, { name: "Test User", email: "ada@example.com", password: "analytical1" });
  token = sessionCookie(response)!.value;
  orgId = (await ctx.db.query("SELECT id FROM organizations")).rows[0].id;
  calls = [];
  providerDown = false;
  sessions = 0;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const call = `${init?.method} ${url.pathname}`;
    calls.push({ call, body: decodeURIComponent(String(init?.body ?? "")) });
    if (providerDown) return Response.json({ error: { message: "nope" } }, { status: 500 });
    if (call === "POST /v1/checkout/sessions") return Response.json({ id: `cs_${++sessions}`, url: "https://stripe.test/pay" });
    if (call === "POST /v1/plans") return Response.json({ id: `plan_${calls.length}` });
    if (call === "POST /v1/subscriptions" && url.hostname.includes("razorpay")) return Response.json({ id: "sub_R" });
    return Response.json({ items: { data: [{ id: "si_1", price: { product: "prod_1" } }] } });
  });
});

const post = (path: string, payload: object = {}) =>
  ctx.app.inject({ method: "POST", url: `/subscriptions/organizations/${orgId}${path}`, payload, cookies: withSession(token) });
const get = (path: string) =>
  ctx.app.inject({ url: `/subscriptions/organizations/${orgId}${path}`, cookies: withSession(token) });
const sent = () => calls.map((item) => item.call);
const state = async () =>
  (await ctx.db.query("SELECT plan_code, status, provider_subscription_id, current_period_end FROM organization_subscriptions")).rows[0];
const effective = async () =>
  (await ctx.app.inject({ url: `/internal/entitlements/${orgId}`, headers: { "x-internal-token": "test-internal-token-of-at-least-32-characters" } })).json().planCode;
const credits = async () => (await ctx.db.query("SELECT plan_credits FROM usage_accounts")).rows[0]?.plan_credits;

const now = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;
let eventNumber = 0;

function stripe(type: string, object: object, options: { id?: string; created?: number; secret?: string } = {}) {
  const payload = JSON.stringify({ id: options.id ?? `evt_${++eventNumber}`, type, created: options.created ?? now(), data: { object } });
  const signature = createHmac("sha256", options.secret ?? STRIPE_SECRET).update(`${now()}.${payload}`).digest("hex");
  return ctx.app.inject({
    method: "POST",
    url: "/subscriptions/webhooks/stripe",
    headers: { "content-type": "application/json", "stripe-signature": `t=${now()},v1=${signature}` },
    payload,
  });
}

/** Starts a checkout and returns a builder for that subscription's invoices. */
async function subscribe(planCode = "pro", subscriptionId = "sub_1", amount = 4900) {
  expect((await post("/checkout", { planCode })).statusCode).toBe(200);
  const attempt = (await ctx.db.query("SELECT id FROM payment_attempts WHERE provider_checkout_id=$1", [`cs_${sessions}`])).rows[0].id;
  return (invoice: string, overrides: { reason?: string; amount?: number; end?: number } = {}) => ({
    id: invoice,
    billing_reason: overrides.reason ?? "subscription_create",
    amount_paid: overrides.amount ?? amount,
    amount_due: overrides.amount ?? amount,
    currency: "usd",
    parent: { subscription_details: { subscription: subscriptionId, metadata: { attempt_id: attempt } } },
    lines: { data: [{ period: { start: now(), end: overrides.end ?? now() + 30 * DAY } }] },
  });
}
const history = async () =>
  (await get("/payments")).json().map((row: { provider_payment_id: string; status: string }) => `${row.provider_payment_id}:${row.status}`).sort();

describe("Stripe subscriptions", () => {
  it("creates a subscription checkout and grants nothing until an invoice is paid", async () => {
    await subscribe();
    expect(calls[0]!.body).toContain("mode=subscription");
    expect(calls[0]!.body).toContain("[recurring][interval]=month");
    await stripe("checkout.session.completed", { id: "cs_1", mode: "subscription", subscription: "sub_1" });
    expect(await state()).toMatchObject({ plan_code: "free" });
    expect(await history()).toEqual([]);
  });

  it("activates, renews, and applies each invoice once", async () => {
    const invoice = await subscribe();
    const first = invoice("in_1");
    await stripe("invoice.paid", first, { id: "evt_a" });
    expect(await state()).toMatchObject({ plan_code: "pro", status: "active", provider_subscription_id: "sub_1" });
    expect(await credits()).toBe(25_000);

    const end = now() + 60 * DAY;
    await stripe("invoice.paid", invoice("in_2", { reason: "subscription_cycle", end }));
    await Promise.all([stripe("invoice.paid", first, { id: "evt_a" }), stripe("invoice.paid", first)]);
    expect((await state()).current_period_end.getTime()).toBe(end * 1000);
    expect(await history()).toEqual(["in_1:succeeded", "in_2:succeeded"]);
  });

  it("ignores a forged event and an invoice for the wrong amount", async () => {
    const invoice = await subscribe();
    expect((await stripe("invoice.paid", invoice("in_1"), { secret: "wrong" })).statusCode).toBe(400);
    expect((await stripe("invoice.paid", invoice("in_1", { amount: 1 }))).statusCode).toBe(200);
    expect(await state()).toMatchObject({ plan_code: "free" });
  });

  it("keeps the plan while a renewal is retried, then drops it if the period runs out", async () => {
    const invoice = await subscribe();
    await stripe("invoice.paid", invoice("in_1"), { created: now() - 100 });
    const renewal = invoice("in_2", { reason: "subscription_cycle" });
    await stripe("invoice.payment_failed", renewal);
    expect(await state()).toMatchObject({ plan_code: "pro", status: "past_due" });
    expect(await history()).toEqual(["in_1:succeeded", "in_2:failed"]);

    const endedAgo = (days: number) => ctx.db.query("UPDATE organization_subscriptions SET current_period_end=now() - make_interval(days => $1)", [days]);
    await endedAgo(1);
    expect(await effective()).toBe("pro");
    await endedAgo(4);
    expect(await effective()).toBe("free");

    // The retry succeeds.
    await stripe("invoice.paid", renewal);
    expect(await state()).toMatchObject({ status: "active" });
    expect(await effective()).toBe("pro");
    expect(await history()).toEqual(["in_1:succeeded", "in_2:succeeded"]);
    // A failure report delivered late changes nothing.
    await stripe("invoice.payment_failed", renewal, { created: now() - 50 });
    expect(await state()).toMatchObject({ status: "active" });
  });

  it("cancels at period end, resumes, and ends when Stripe says so", async () => {
    const invoice = await subscribe();
    await stripe("invoice.paid", invoice("in_1"));
    calls = [];
    expect((await post("/cancel")).statusCode).toBe(200);
    expect(calls).toEqual([{ call: "POST /v1/subscriptions/sub_1", body: "cancel_at_period_end=true" }]);
    expect(await state()).toMatchObject({ plan_code: "pro", status: "canceled" });
    expect((await post("/reactivate")).statusCode).toBe(200);
    expect(await state()).toMatchObject({ status: "active" });

    await stripe("customer.subscription.updated", { id: "sub_1", cancel_at_period_end: true });
    expect(await state()).toMatchObject({ status: "canceled" });
    await stripe("customer.subscription.deleted", { id: "sub_1" });
    expect(await state()).toMatchObject({ status: "expired" });
    expect(await effective()).toBe("free");
    expect(await credits()).toBe(500);
    // Late money for the ended subscription is recorded, and revives nothing.
    await stripe("invoice.paid", invoice("in_2", { reason: "subscription_cycle" }));
    expect(await state()).toMatchObject({ status: "expired" });
    expect(await history()).toContain("in_2:succeeded");
  });

  it("changes nothing when the provider refuses a cancellation", async () => {
    const invoice = await subscribe();
    await stripe("invoice.paid", invoice("in_1"));
    providerDown = true;
    expect((await post("/cancel")).statusCode).toBe(503);
    expect((await post("", { planCode: "free" })).statusCode).toBe(503);
    expect(await state()).toMatchObject({ plan_code: "pro", status: "active" });
  });

  it("cancels the replaced subscription on an upgrade, retrying if that fails", async () => {
    const starter = await subscribe("starter", "sub_1", 1900);
    await stripe("invoice.paid", starter("in_1"));
    expect((await post("/checkout", { planCode: "starter" })).statusCode).toBe(409);
    const pro = await subscribe("pro", "sub_2");
    calls = [];
    providerDown = true;
    await stripe("invoice.paid", pro("in_2"));
    expect(await state()).toMatchObject({ plan_code: "pro", provider_subscription_id: "sub_2" });
    providerDown = false;
    await stripe("invoice.paid", pro("in_3", { reason: "subscription_cycle" }));
    expect(sent()).toEqual(["DELETE /v1/subscriptions/sub_1", "DELETE /v1/subscriptions/sub_1"]);
    // Its own "deleted" event must not end the new plan.
    await stripe("customer.subscription.deleted", { id: "sub_1" });
    expect(await state()).toMatchObject({ plan_code: "pro", status: "active" });
  });

  it("sends a downgrade to Stripe and renews at the new price", async () => {
    const invoice = await subscribe();
    await stripe("invoice.paid", invoice("in_1"));
    calls = [];
    expect((await post("", { planCode: "starter" })).statusCode).toBe(200);
    expect(calls[1]!.body).toContain("unit_amount]=1900");
    expect(calls[1]!.body).toContain("proration_behavior=none");
    await stripe("invoice.paid", invoice("in_2", { reason: "subscription_cycle", amount: 1900 }));
    expect(await state()).toMatchObject({ plan_code: "starter", status: "active" });
    expect(await history()).toContain("in_2:succeeded");
  });
});

describe("Razorpay subscriptions", () => {
  async function checkout() {
    await ctx.db.query(
      "INSERT INTO regional_payment_config (region_code,country_code,currency,provider) VALUES ('IN','IN','INR','razorpay') ON CONFLICT DO NOTHING",
    );
    const response = await post("/checkout", { planCode: "pro", country: "IN", currency: "INR" });
    expect(response.json()).toMatchObject({ provider: "razorpay", subscriptionId: "sub_R" });
    const plan = (await ctx.db.query("SELECT provider_plan_id, amount_minor FROM razorpay_plans")).rows[0];
    return { planId: plan.provider_plan_id as string, amount: plan.amount_minor as number };
  }

  function razorpay(event: string, planId: string, payment?: { id: string; amount: number }, created = now()) {
    const payload = JSON.stringify({
      event,
      created_at: created,
      payload: {
        subscription: { entity: { id: "sub_R", plan_id: planId, current_start: created, current_end: created + 30 * DAY } },
        ...(payment && { payment: { entity: { ...payment, currency: "INR", status: "captured" } } }),
      },
    });
    return ctx.app.inject({
      method: "POST",
      url: "/subscriptions/webhooks/razorpay",
      headers: { "content-type": "application/json", "x-razorpay-signature": createHmac("sha256", RAZORPAY_SECRET).update(payload).digest("hex") },
      payload,
    });
  }

  it("activates on a charge, once, and handles failure and cancellation", async () => {
    const { planId, amount } = await checkout();
    expect(sent()).toEqual(["POST /v1/plans", "POST /v1/subscriptions"]);
    await razorpay("subscription.authenticated", planId);
    await razorpay("subscription.charged", planId, { id: "pay_0", amount: 1 });
    expect(await state()).toMatchObject({ plan_code: "free" });

    await razorpay("subscription.charged", planId, { id: "pay_1", amount }, now() - 100);
    await razorpay("subscription.charged", planId, { id: "pay_1", amount }, now() - 100);
    expect(await state()).toMatchObject({ plan_code: "pro", status: "active", provider_subscription_id: "sub_R" });
    expect(await history()).toEqual(["pay_1:succeeded"]);

    await razorpay("subscription.pending", planId);
    expect(await state()).toMatchObject({ plan_code: "pro", status: "past_due" });
    await razorpay("subscription.charged", planId, { id: "pay_2", amount }, now() + 1);
    expect(await state()).toMatchObject({ status: "active" });

    calls = [];
    expect((await post("/cancel")).statusCode).toBe(200);
    expect(calls).toEqual([{ call: "POST /v1/subscriptions/sub_R/cancel", body: '{"cancel_at_cycle_end":true}' }]);
    expect((await post("/reactivate")).statusCode).toBe(409);
    await razorpay("subscription.cancelled", planId);
    expect(await state()).toMatchObject({ status: "expired" });
  });

  it("verifies the checkout signature without granting anything", async () => {
    await checkout();
    const verify = (signature: string) => post("/payments/razorpay/verify", { subscriptionId: "sub_R", paymentId: "pay_1", signature });
    expect((await verify("00")).statusCode).toBe(400);
    const signature = createHmac("sha256", KEY_SECRET).update("pay_1|sub_R").digest("hex");
    expect((await verify(signature)).json()).toEqual({ activated: false });
    expect(await state()).toMatchObject({ plan_code: "free" });
  });
});
