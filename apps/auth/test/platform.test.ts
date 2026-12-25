import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { totpCode, totpStep } from "../src/modules/two-factor/totp.js";
import { ada, register, sessionCookie, setupTestApp, withSession } from "./helpers.js";

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let admin: Record<string, string>;
let customer: Record<string, string>;
let customerId: string;
let orgId: string;
let slug: string;

beforeAll(async () => {
  ctx = await setupTestApp({ STRIPE_SECRET_KEY: "sk_test_x" });
});
afterAll(() => ctx.close());
afterEach(() => vi.unstubAllGlobals());

const signUp = async (email: string) => withSession(sessionCookie(await register(ctx.app, { ...ada, email }))!.value);
const elevate = (email: string) =>
  ctx.db.query(
    `INSERT INTO platform_elevations (session_id, expires_at)
     SELECT s.id, now() + interval '10 minutes' FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1
     ON CONFLICT (session_id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
    [email],
  );

beforeEach(async () => {
  // Audit rows are append-only, so they are only ever cleared wholesale.
  await ctx.db.query("TRUNCATE users, sessions, organizations, platform_audit_logs CASCADE");
  await ctx.db.query("DELETE FROM subscription_plans WHERE code = 'team'");
  admin = await signUp("root@example.com");
  customer = await signUp("ada@example.com");
  await ctx.db.query("INSERT INTO platform_administrators (user_id) SELECT id FROM users WHERE email = 'root@example.com'");
  const { rows } = await ctx.db.query<{ user_id: string; id: string; slug: string }>(
    `SELECT m.user_id, o.id, o.slug FROM organizations o JOIN memberships m ON m.organization_id = o.id
     JOIN users u ON u.id = m.user_id WHERE u.email = 'ada@example.com'`,
  );
  ({ user_id: customerId, id: orgId, slug } = rows[0]!);
});

const call = (method: "GET" | "POST" | "PATCH", url: string, cookies = admin, payload?: object, headers = {}) =>
  ctx.app.inject({ method, url, cookies, headers, ...(payload && { payload }) });

const actions = async () =>
  (await ctx.db.query<{ action: string }>("SELECT action FROM platform_audit_logs ORDER BY created_at, id")).rows.map((row) => row.action);

describe("access", () => {
  it("gives organization owners nothing, and records attempted changes", async () => {
    for (const path of ["me", "overview", "users", "organizations", "payments", "plans", "audit"]) {
      expect((await call("GET", `/platform/admin/${path}`, customer)).statusCode).toBe(403);
    }
    const attempt = await call("PATCH", `/platform/admin/subscriptions/${orgId}`, customer, { planCode: "enterprise" });
    expect(attempt.statusCode).toBe(403);
    expect(await actions()).toContain("platform.access_denied");
    // The old route that let an organization refund itself is gone.
    const own = await call("POST", `/subscriptions/organizations/${orgId}/payments/${customerId}/refunds`, customer, {});
    expect(own.statusCode).toBe(404);
  });

  it("asks for password and second factor before any change", async () => {
    const change = () => call("PATCH", `/platform/admin/users/${customerId}`, admin, { suspended: false, reason: "testing access" });
    expect((await change()).json().error.code).toBe("REAUTH_REQUIRED");

    const elevation = (body: object) => call("POST", "/platform/admin/elevate", admin, body);
    expect((await elevation({ password: ada.password, code: "000000" })).statusCode).toBe(403); // no 2FA yet

    const setup = await call("POST", "/auth/2fa/setup", admin, { password: ada.password });
    const key = setup.json().secret as string;
    const bits = [...key].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
    const secret = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
    await call("POST", "/auth/2fa/enable", admin, { code: totpCode(secret, totpStep() - 1) });

    expect((await elevation({ password: "wrong-password1", code: totpCode(secret, totpStep()) })).statusCode).toBe(403);
    expect((await elevation({ password: ada.password, code: totpCode(secret, totpStep()) })).statusCode).toBe(200);
    expect((await change()).statusCode).toBe(200);
  });

  it("keeps the audit log append-only", async () => {
    await elevate("root@example.com");
    await call("PATCH", `/platform/admin/users/${customerId}`, admin, { suspended: false, reason: "testing audit" });
    await expect(ctx.db.query("DELETE FROM platform_audit_logs")).rejects.toThrow("append-only");
    await expect(ctx.db.query("UPDATE platform_audit_logs SET action = 'x'")).rejects.toThrow("append-only");
  });
});

describe("users, plans and subscriptions", () => {
  beforeEach(() => elevate("root@example.com"));

  it("needs the email typed to suspend, and signs the user out", async () => {
    const suspend = (confirm?: string) =>
      call("PATCH", `/platform/admin/users/${customerId}`, admin, { suspended: true, reason: "abuse report", confirm });
    expect((await suspend("someone@else.com")).statusCode).toBe(400);
    expect((await suspend("ada@example.com")).statusCode).toBe(200);
    expect((await call("GET", "/auth/me", customer)).statusCode).toBe(401);
    const list = (await call("GET", "/platform/admin/users?status=suspended&q=ada")).json();
    expect(list).toMatchObject({ total: 1, items: [{ email: "ada@example.com" }] });
  });

  it("creates and edits plans, protecting the free plan and subscribed plans", async () => {
    const plan = {
      code: "team", name: "Team", description: "For teams", monthlyCents: 2900, yearlyCents: 29000, trialDays: 0,
      entitlements: { agents: 5, workflows: 5, team_members: 5, executions: 100, usage_units: 100, history_days: 30, knowledge_gb: 2 },
      active: true, featured: false, highlights: [], sortOrder: 25, reason: "new tier",
    };
    expect((await call("POST", "/platform/admin/plans", admin, plan)).statusCode).toBe(201);
    expect((await call("POST", "/platform/admin/plans", admin, plan)).statusCode).toBe(409);
    expect((await call("POST", "/platform/admin/plans", admin, { ...plan, code: "bad", entitlements: {} })).statusCode).toBe(400);
    expect((await call("PATCH", "/platform/admin/plans/team", admin, { yearlyCents: null, reason: "half priced" })).statusCode).toBe(400);
    expect((await call("PATCH", "/platform/admin/plans/free", admin, { active: false, reason: "remove free", confirm: "free" })).statusCode).toBe(400);
    // "free" has subscribers, so even a rename must be confirmed.
    expect((await call("PATCH", "/platform/admin/plans/free", admin, { name: "Free", reason: "rename it" })).statusCode).toBe(400);
    expect((await call("PATCH", "/platform/admin/plans/team", admin, { monthlyCents: 3900, reason: "price rise" })).statusCode).toBe(200);
    const listed = (await call("GET", "/platform/admin/plans")).json().find((row: { code: string }) => row.code === "team");
    expect(listed).toMatchObject({ monthlyCents: 3900, subscribers: 0 });
    expect(await actions()).toEqual(expect.arrayContaining(["plan.created", "plan.updated"]));
  });

  it("assigns and cancels plans with the organization name typed", async () => {
    const assign = (confirm: string) =>
      call("PATCH", `/platform/admin/subscriptions/${orgId}`, admin, { planCode: "pro", reason: "goodwill", confirm });
    expect((await assign("nope")).statusCode).toBe(400);
    expect((await assign(slug)).statusCode).toBe(200);
    const cancel = await call("POST", `/platform/admin/subscriptions/${orgId}/cancel`, admin, { atPeriodEnd: false, reason: "requested", confirm: slug });
    expect(cancel.statusCode).toBe(200);
    const found = (await call("GET", `/platform/admin/organizations?q=${slug}`)).json();
    expect(found.items[0]).toMatchObject({ plan_code: "pro", status: "expired" });
  });
});

describe("refunds", () => {
  let paymentId: string;
  let sent: { key: string; amount: string }[];
  let answer: () => Promise<Response>;

  beforeEach(async () => {
    await elevate("root@example.com");
    paymentId = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO payments (organization_id, provider, provider_payment_id, amount_minor, currency, status)
         VALUES ($1, 'stripe', 'pi_1', 1000, 'USD', 'succeeded') RETURNING id`,
        [orgId],
      )
    ).rows[0]!.id;
    sent = [];
    answer = async () => Response.json({ id: `re_${sent.length}`, status: "succeeded" });
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push({
        key: (init.headers as Record<string, string>)["idempotency-key"]!,
        amount: (init.body as URLSearchParams).get("amount")!,
      });
      return answer();
    });
  });

  const refund = (amountMinor: number | undefined, requestKey: string) =>
    call("POST", `/platform/admin/payments/${paymentId}/refunds`, admin, { amountMinor, reason: "duplicate charge", confirm: slug }, { "idempotency-key": requestKey });

  it("never refunds more than was paid, and repeats a request only once", async () => {
    const [first, second] = await Promise.all([refund(700, "request-one"), refund(700, "request-two")]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    expect(sent).toHaveLength(1);
    const key = first.statusCode === 200 ? "request-one" : "request-two";
    expect((await refund(700, key)).json().status).toBe("succeeded");
    expect(sent).toHaveLength(1);
    expect((await refund(undefined, "request-rest")).statusCode).toBe(200);
    expect(sent[1]!.amount).toBe("300");
    const { rows } = await ctx.db.query("SELECT status FROM payments WHERE id = $1", [paymentId]);
    expect(rows[0]!.status).toBe("refunded");
    expect(await actions()).toEqual(expect.arrayContaining(["refund.requested", "refund.succeeded"]));
  });

  it("frees the amount when the provider refuses", async () => {
    answer = async () => Response.json({ error: { message: "no" } }, { status: 400 });
    expect((await refund(1000, "request-refused")).json().status).toBe("failed");
    answer = async () => Response.json({ id: "re_ok", status: "succeeded" });
    expect((await refund(1000, "request-again")).json().status).toBe("succeeded");
  });

  it("holds the amount when the provider doesn't answer, and retries under the same key", async () => {
    answer = async () => Promise.reject(new Error("timeout"));
    const unanswered = (await refund(1000, "request-lost")).json();
    expect(unanswered.status).toBe("pending");
    expect((await refund(1000, "request-other")).statusCode).toBe(409);
    answer = async () => Response.json({ id: "re_late", status: "succeeded" });
    expect((await call("POST", `/platform/admin/refunds/${unanswered.id}/retry`)).json().status).toBe("succeeded");
    expect(sent[1]!.key).toBe(sent[0]!.key);
  });
});

describe("impersonation", () => {
  beforeEach(() => elevate("root@example.com"));
  const start = () => call("POST", `/platform/admin/users/${customerId}/impersonate`, admin, { reason: "support ticket 12" });

  it("shows the customer's account read-only until stopped", async () => {
    expect((await start()).statusCode).toBe(200);
    const me = (await call("GET", "/auth/me")).json();
    expect(me.user.email).toBe("ada@example.com");
    expect(me.impersonation.expiresAt).toBeTruthy();

    const verify = await ctx.app.inject({
      method: "POST",
      url: "/internal/sessions/verify",
      headers: { "x-internal-token": "test-internal-token-of-at-least-32-characters" },
      payload: { token: admin["af_session"] },
    });
    expect(verify.json()).toMatchObject({ userId: customerId, readOnly: true });

    expect((await call("POST", "/organizations", admin, { name: "Sneaky" })).statusCode).toBe(403);
    expect((await call("POST", "/auth/2fa/setup", admin, { password: ada.password })).statusCode).toBe(403);
    expect((await call("GET", "/platform/admin/users")).statusCode).toBe(403);

    expect((await call("POST", "/platform/impersonation/stop")).statusCode).toBe(204);
    expect((await call("GET", "/auth/me")).json().user.email).toBe("root@example.com");
    // Elevation does not survive impersonation.
    expect((await start()).json().error.code).toBe("REAUTH_REQUIRED");
    expect(await actions()).toEqual(["impersonation.started", "impersonation.ended"]);
  });

  it("ends by itself, and never targets an administrator", async () => {
    await start();
    await ctx.db.query("UPDATE sessions SET impersonation_expires_at = now() - interval '1 minute' WHERE impersonated_user_id IS NOT NULL");
    expect((await call("GET", "/auth/me")).json().user.email).toBe("root@example.com");
    await elevate("root@example.com");
    const other = await signUp("second@example.com");
    await ctx.db.query("INSERT INTO platform_administrators (user_id) SELECT id FROM users WHERE email = 'second@example.com'");
    const id = (await call("GET", "/auth/me", other)).json().user.id;
    expect((await call("POST", `/platform/admin/users/${id}/impersonate`, admin, { reason: "curiosity" })).statusCode).toBe(409);
  });
});
