import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { register, sessionCookie, setupTestApp, withSession } from "./helpers.js";

const RAZORPAY_SECRET = "razorpay-test-webhook-secret";
const STRIPE_SECRET = "stripe-test-webhook-secret";

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let token: string;
let orgId: string;

beforeAll(async () => {
  ctx = await setupTestApp({ RAZORPAY_WEBHOOK_SECRET: RAZORPAY_SECRET, STRIPE_WEBHOOK_SECRET: STRIPE_SECRET });
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  await ctx.db.query("TRUNCATE payment_webhook_events");
  ({ token, orgId } = await signUp("ada@example.com"));
});

async function signUp(email: string) {
  const response = await register(ctx.app, { name: "Test User", email, password: "analytical1" });
  const { rows } = await ctx.db.query<{ organization_id: string }>(
    "SELECT m.organization_id FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.email=$1",
    [email],
  );
  return { token: sessionCookie(response)!.value, orgId: rows[0]!.organization_id };
}

const post = (path: string, payload: object = {}, session = token) =>
  ctx.app.inject({ method: "POST", url: `/subscriptions/organizations/${orgId}${path}`, payload, cookies: withSession(session) });

const change = (planCode: string, interval = "monthly") => post("", { planCode, interval });

async function subscription() {
  const { rows } = await ctx.db.query(
    "SELECT plan_code, status, current_period_end FROM organization_subscriptions WHERE organization_id=$1",
    [orgId],
  );
  return rows[0];
}

async function setSubscription(plan: string, status: string, periodEnd: string) {
  await ctx.db.query(
    `UPDATE organization_subscriptions SET plan_code=$2, status=$3, current_period_end=now() + $4::interval
     WHERE organization_id=$1`,
    [orgId, plan, status, periodEnd],
  );
}

async function createAttempt(provider: "razorpay" | "stripe", orderId: string, plan = "pro") {
  await ctx.db.query(
    `INSERT INTO payment_attempts (organization_id, plan_code, provider, provider_order_id, amount_minor, currency, interval)
     VALUES ($1,$2,$3,$4,4900,$5,'monthly')`,
    [orgId, plan, provider, orderId, provider === "stripe" ? "USD" : "INR"],
  );
}

function razorpayWebhook(overrides: { event?: string; secret?: string; [key: string]: unknown } = {}) {
  const { event = "payment.captured", secret = RAZORPAY_SECRET, ...entity } = overrides;
  const payload = JSON.stringify({
    event,
    payload: { payment: { entity: { id: "pay_1", order_id: "order_1", amount: 4900, currency: "INR", status: "captured", ...entity } } },
  });
  return ctx.app.inject({
    method: "POST",
    url: "/subscriptions/webhooks/razorpay",
    headers: { "content-type": "application/json", "x-razorpay-signature": createHmac("sha256", secret).update(payload).digest("hex") },
    payload,
  });
}

function stripeWebhook(object: Record<string, unknown> = {}, ageSeconds = 0) {
  const payload = JSON.stringify({
    id: "evt_1",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_1", payment_status: "paid", payment_intent: "pi_1", amount_total: 4900, currency: "usd",
        metadata: { organization_id: orgId, plan_code: "pro" }, ...object,
      },
    },
  });
  const timestamp = Math.floor(Date.now() / 1000) - ageSeconds;
  const signature = createHmac("sha256", STRIPE_SECRET).update(`${timestamp}.${payload}`).digest("hex");
  return ctx.app.inject({
    method: "POST",
    url: "/subscriptions/webhooks/stripe",
    headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signature}` },
    payload,
  });
}

const count = async (table: "payments" | "invoices") =>
  Number((await ctx.db.query(`SELECT count(*) FROM ${table}`)).rows[0].count);

describe("plan-change API", () => {
  it.each(["starter", "pro", "business"])("refuses an owner taking %s without payment", async (plan) => {
    const response = await change(plan);
    expect(response.statusCode).toBe(402);
    expect(response.json().error.code).toBe("PAYMENT_REQUIRED");
    expect((await subscription()).plan_code).toBe("free");
  });

  it("applies the same rule to admins and refuses other members and outsiders", async () => {
    const other = await signUp("grace@example.com");
    expect((await post("", { planCode: "free" }, other.token)).statusCode).toBe(404);
    const join = (role: string) =>
      ctx.db.query(
        `INSERT INTO memberships (organization_id, user_id, role)
         SELECT $1, id, $2 FROM users WHERE email='grace@example.com'
         ON CONFLICT (organization_id, user_id) DO UPDATE SET role=EXCLUDED.role`,
        [orgId, role],
      );
    await join("member");
    expect((await post("", { planCode: "free" }, other.token)).statusCode).toBe(403);
    await join("admin");
    expect((await post("", { planCode: "pro" }, other.token)).statusCode).toBe(402);
    expect((await subscription()).plan_code).toBe("free");
  });

  it("allows downgrades of a live paid plan without extending it, then a move to free", async () => {
    await setSubscription("business", "active", "10 days");
    const before = await subscription();
    expect((await change("starter")).statusCode).toBe(200);
    expect(await subscription()).toEqual({ ...before, plan_code: "starter" });
    expect((await change("pro")).statusCode).toBe(402);
    expect((await change("starter", "yearly")).statusCode).toBe(402);
    expect((await change("free")).statusCode).toBe(200);
    expect(await subscription()).toEqual({ plan_code: "free", status: "active", current_period_end: null });
  });

  it("does not turn a lapsed plan into a live one by downgrading or reactivating", async () => {
    await setSubscription("business", "active", "-1 day");
    expect((await change("starter")).statusCode).toBe(402);
    expect((await post("/reactivate")).statusCode).toBe(409);
    await post("/cancel");
    expect((await post("/reactivate")).statusCode).toBe(409);
  });

  it("reactivates a canceled plan that still has time left", async () => {
    await setSubscription("pro", "active", "10 days");
    await post("/cancel");
    expect((await post("/reactivate")).statusCode).toBe(200);
    expect(await subscription()).toMatchObject({ plan_code: "pro", status: "active" });
  });
});

describe("payment webhooks", () => {
  it("activates once, despite replays and a second event for the same order", async () => {
    await createAttempt("razorpay", "order_1");
    await razorpayWebhook({ event: "payment.authorized", status: "authorized" });
    expect((await subscription()).plan_code).toBe("free");

    expect((await razorpayWebhook()).statusCode).toBe(200);
    expect(await subscription()).toMatchObject({ plan_code: "pro", status: "active" });

    await change("free");
    await razorpayWebhook();
    await razorpayWebhook({ id: "pay_2" });
    await razorpayWebhook({ event: "payment.failed", status: "failed" });
    expect(await subscription()).toMatchObject({ plan_code: "free", status: "active" });
  });

  it("activates once when the same event is delivered concurrently", async () => {
    await createAttempt("razorpay", "order_1");
    const responses = await Promise.all([razorpayWebhook(), razorpayWebhook()]);
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
    expect(await count("payments")).toBe(1);
    expect(await count("invoices")).toBe(1);
  });

  it.each([
    ["a forged signature", { secret: "wrong" }],
    ["an unknown order", { order_id: "order_other" }],
    ["a short amount", { amount: 1 }],
    ["another currency", { currency: "USD" }],
    ["an uncaptured payment", { status: "authorized" }],
  ])("ignores %s", async (_label, overrides) => {
    await createAttempt("razorpay", "order_1");
    await razorpayWebhook(overrides);
    expect((await subscription()).plan_code).toBe("free");
    expect(await count("payments")).toBe(0);
  });

  it.each([
    ["another workspace", { metadata: { organization_id: "00000000-0000-0000-0000-000000000000", plan_code: "pro" } }],
    ["another plan", { metadata: { organization_id: "", plan_code: "business" } }],
    ["an unpaid session", { payment_status: "unpaid" }],
  ])("ignores a Stripe event for %s", async (_label, overrides) => {
    await createAttempt("stripe", "cs_1");
    expect((await stripeWebhook(overrides)).statusCode).toBe(200);
    expect((await subscription()).plan_code).toBe("free");
  });

  it("activates from a fresh Stripe event and refuses a stale one", async () => {
    await createAttempt("stripe", "cs_1");
    expect((await stripeWebhook({}, 3600)).statusCode).toBe(400);
    expect((await subscription()).plan_code).toBe("free");
    expect((await post("/payments/stripe/verify", { sessionId: "cs_1" })).json()).toEqual({ activated: false });
    expect((await stripeWebhook()).statusCode).toBe(200);
    expect((await subscription()).plan_code).toBe("pro");
    expect((await post("/payments/stripe/verify", { sessionId: "cs_1" })).json()).toEqual({ activated: true });
  });

  it("processes the provider's retry after a failure", async () => {
    await createAttempt("razorpay", "order_1");
    await ctx.db.query("ALTER TABLE invoices ADD CONSTRAINT test_outage CHECK (false) NOT VALID");
    try {
      expect((await razorpayWebhook()).statusCode).toBe(500);
      expect((await subscription()).plan_code).toBe("free");
    } finally {
      await ctx.db.query("ALTER TABLE invoices DROP CONSTRAINT test_outage");
    }
    expect((await razorpayWebhook()).statusCode).toBe(200);
    expect((await subscription()).plan_code).toBe("pro");
  });
});
