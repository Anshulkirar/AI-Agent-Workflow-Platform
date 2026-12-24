import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { register, sessionCookie, setupTestApp, withSession } from "./helpers.js";

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let token: string;
let orgId: string;
/** The amount each provider was asked to charge, in minor units. */
let charged: number[];
let subscriptions = 0;

beforeAll(async () => {
  ctx = await setupTestApp({
    STRIPE_SECRET_KEY: "sk_test_x",
    STRIPE_SUCCESS_URL: "http://localhost:3000/ok",
    STRIPE_CANCEL_URL: "http://localhost:3000/no",
    RAZORPAY_KEY_ID: "rzp_test_x",
    RAZORPAY_KEY_SECRET: "secret",
    RAZORPAY_INR_PER_USD: "83",
  });
});
afterAll(() => ctx.close());
afterEach(async () => {
  vi.unstubAllGlobals();
  await ctx.db.query("UPDATE subscription_plans SET monthly_cents=4900 WHERE code='pro'");
  await ctx.db.query("UPDATE regional_tax_rules SET tax_rate_bps=0 WHERE country_code='IN'");
});
beforeEach(async () => {
  await ctx.reset();
  await ctx.db.query("TRUNCATE razorpay_plans");
  const response = await register(ctx.app, { name: "Test User", email: "ada@example.com", password: "analytical1" });
  token = sessionCookie(response)!.value;
  orgId = (await ctx.db.query("SELECT id FROM organizations")).rows[0].id;
  charged = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    if (path === "/v1/checkout/sessions") {
      charged.push(Number(new URLSearchParams(String(init!.body)).get("line_items[0][price_data][unit_amount]")));
      return Response.json({ id: `cs_${charged.length}`, url: "https://stripe.test/pay" });
    }
    if (path === "/v1/plans") {
      charged.push(JSON.parse(String(init!.body)).item.amount);
      return Response.json({ id: `plan_${charged.length}` });
    }
    // Real ids are unique, and so is our column for them.
    return Response.json({ id: `sub_${++subscriptions}` });
  });
});

const list = async (country?: string) =>
  (await ctx.app.inject({ url: `/subscriptions/plans${country ? `?country=${country}` : ""}` })).json();
const priced = (body: { plans: { code: string; prices: { monthly: number; yearly: number } }[] }, code: string) =>
  body.plans.find((plan) => plan.code === code)!.prices;
const checkout = (payload: object) =>
  ctx.app.inject({ method: "POST", url: `/subscriptions/organizations/${orgId}/checkout`, payload, cookies: withSession(token) });

describe("pricing", () => {
  it("publishes the database prices and the enforced limits without signing in", async () => {
    const body = await list();
    expect(body).toMatchObject({ currency: "USD", taxRateBps: 0 });
    expect(priced(body, "pro")).toEqual({ monthly: 4900, yearly: 47040 });
    expect(priced(body, "enterprise")).toEqual({ monthly: null, yearly: null });
    const pro = body.plans.find((plan: { code: string }) => plan.code === "pro");
    expect(pro.features).toEqual(expect.arrayContaining(["Unlimited agents per workspace", "50 workflows per workspace", "25,000 credits / month"]));
  });

  it.each([
    ["USD", undefined, "monthly"],
    ["USD", undefined, "yearly"],
    ["INR", "IN", "monthly"],
    ["INR", "IN", "yearly"],
  ] as const)("charges in %s exactly what is listed (%s, %s)", async (currency, country, interval) => {
    await ctx.db.query("UPDATE regional_tax_rules SET tax_rate_bps=1800 WHERE country_code='IN'");
    const body = await list(country);
    expect(body.currency).toBe(currency);
    for (const code of ["starter", "pro", "business"]) {
      const amount = priced(body, code)[interval];
      const response = await checkout({ planCode: code, interval, country, expectedAmountMinor: amount });
      expect(response.json()).toMatchObject({ amountMinor: amount, currency });
      expect(charged.at(-1)).toBe(amount);
    }
  });

  it("follows a price change in the database, and refuses to charge a stale price", async () => {
    const shown = priced(await list(), "pro").monthly;
    await ctx.db.query("UPDATE subscription_plans SET monthly_cents=5900 WHERE code='pro'");
    expect(priced(await list(), "pro").monthly).toBe(5900);
    const stale = await checkout({ planCode: "pro", expectedAmountMinor: shown });
    expect(stale.statusCode).toBe(409);
    expect(charged).toEqual([]);
    expect((await checkout({ planCode: "pro", expectedAmountMinor: 5900 })).json()).toMatchObject({ amountMinor: 5900 });
  });
});
