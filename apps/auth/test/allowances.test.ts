import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMeteringService } from "../src/modules/subscriptions/metering.service.js";
import { register, sessionCookie, setupTestApp, withSession } from "./helpers.js";

const SECRET = "razorpay-test-webhook-secret";

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let metering: ReturnType<typeof createMeteringService>;
let token: string;
let orgId: string;
let order = 0;

beforeAll(async () => {
  ctx = await setupTestApp({ RAZORPAY_WEBHOOK_SECRET: SECRET, BOOTSTRAP_ADMIN_EMAIL: "ada@example.com" });
  metering = createMeteringService(ctx.db);
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  await ctx.db.query("TRUNCATE payment_webhook_events");
  token = sessionCookie(await register(ctx.app))!.value;
  orgId = (await ctx.db.query<{ id: string }>("SELECT id FROM organizations")).rows[0]!.id;
});

/** A paid order, delivered the way the provider does it; `deliveries` repeats the same event. */
async function pay(plan: string, deliveries = 1) {
  const id = `order_${++order}`;
  await ctx.db.query(
    `INSERT INTO payment_attempts (organization_id, plan_code, provider, provider_order_id, amount_minor, currency, interval)
     VALUES ($1,$2,'razorpay',$3,4900,'INR','monthly')`,
    [orgId, plan, id],
  );
  const payload = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: `pay_${id}`, order_id: id, amount: 4900, currency: "INR", status: "captured" } } },
  });
  const signature = createHmac("sha256", SECRET).update(payload).digest("hex");
  const send = () =>
    ctx.app.inject({
      method: "POST",
      url: "/subscriptions/webhooks/razorpay",
      headers: { "content-type": "application/json", "x-razorpay-signature": signature },
      payload,
    });
  const responses = await Promise.all(Array.from({ length: deliveries }, send));
  expect(responses.map((response) => response.statusCode)).toEqual(Array(deliveries).fill(200));
}

const change = (planCode: string) =>
  ctx.app.inject({
    method: "POST",
    url: `/subscriptions/organizations/${orgId}`,
    payload: { planCode, interval: "monthly" },
    cookies: withSession(token),
  });

const account = async () => (await metering.account(orgId))!;
const spend = (credits: number, key: string) => metering.deduct(orgId, key, "agent_execution", credits);

/** The grants and changes, oldest first. */
async function allowanceHistory() {
  const rows = (await metering.history(orgId)).reverse();
  return rows
    .filter((row) => row.category === "monthly_allowance" || row.category === "plan_change")
    .map((row) => [row.category, (row.metadata as { planCode: string }).planCode, row.credits, row.balance_after]);
}

/** Makes the current month's grant look like last month's. */
async function nextMonth() {
  await ctx.db.query("UPDATE usage_accounts SET period_start = period_start - interval '1 month', period_end = date_trunc('month', now())");
  await ctx.db.query("UPDATE usage_ledger SET idempotency_key = 'previous:' || idempotency_key WHERE category='monthly_allowance'");
}

describe("plan allowances", () => {
  it("adds the difference on upgrade and keeps what was already spent", async () => {
    await spend(100, "a");
    await pay("pro");
    expect(await account()).toMatchObject({ plan_credits: 25000, balance_credits: 24900 });
    expect(await allowanceHistory()).toEqual([
      ["monthly_allowance", "free", 500, 500],
      ["plan_change", "pro", 24500, 24900],
    ]);
  });

  it("grants once for a payment delivered twice at the same time, and nothing for a renewal", async () => {
    await pay("pro", 2);
    await pay("pro");
    expect(await account()).toMatchObject({ balance_credits: 25000 });
    expect(await allowanceHistory()).toHaveLength(2);
  });

  it("applies downgrades and the move to free at once, never going below zero", async () => {
    await pay("business");
    await spend(30000, "a");
    expect((await change("pro")).statusCode).toBe(200);
    expect(await account()).toMatchObject({ plan_credits: 25000, balance_credits: 0 });
    expect((await change("free")).statusCode).toBe(200);
    expect((await change("free")).statusCode).toBe(200);
    expect(await account()).toMatchObject({ plan_credits: 500, balance_credits: 0 });
    // Paying again does not give the spent credits back.
    await pay("business");
    expect(await account()).toMatchObject({ balance_credits: 70000 });
    expect((await allowanceHistory()).slice(2)).toEqual([
      ["plan_change", "pro", -70000, 0],
      ["plan_change", "free", 0, 0],
      ["plan_change", "business", 70000, 70000],
    ]);
  });

  it("leaves purchased credits alone and spends plan credits first", async () => {
    await metering.addCredits(orgId, 50, "p1");
    await spend(520, "a");
    expect(await account()).toMatchObject({ balance_credits: 30, purchased_credits: 30 });
    await pay("starter");
    expect(await account()).toMatchObject({ balance_credits: 4530, purchased_credits: 30 });
  });

  it("expires unused plan credits each month, carries purchased ones, and grants once", async () => {
    await spend(100, "a");
    await metering.addCredits(orgId, 50, "p1");
    await nextMonth();
    await Promise.all([account(), account(), spend(1, "b")]);
    expect(await account()).toMatchObject({ balance_credits: 549, purchased_credits: 50, plan_credits_used: 1 });
    expect((await allowanceHistory()).slice(1)).toEqual([["monthly_allowance", "free", 100, 550]]);
  });

  it("falls back to the free allowance when a paid period lapses", async () => {
    await pay("pro");
    await ctx.db.query("UPDATE organization_subscriptions SET current_period_end = now() - interval '1 day'");
    expect(await account()).toMatchObject({ plan_credits: 500, balance_credits: 500 });
  });

  it("follows a plan set by a platform administrator", async () => {
    const response = await ctx.app.inject({
      method: "PATCH",
      url: `/platform/admin/subscriptions/${orgId}`,
      payload: { planCode: "enterprise" },
      cookies: withSession(token),
    });
    expect(response.statusCode).toBe(200);
    expect(await account()).toMatchObject({ plan_credits: 2147483647, balance_credits: 2147483647 });
  });
});
