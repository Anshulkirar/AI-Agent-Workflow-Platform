import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ada, login, registerAndGetToken, sessionCookie, setupTestApp, withSession } from "./helpers.js";

const ctx = await setupTestApp();
let token: string;
beforeEach(async () => {
  await ctx.reset();
  // The outbox has no foreign key to users, so truncating them leaves it.
  await ctx.db.query("TRUNCATE notification_outbox");
  token = await registerAndGetToken(ctx.app);
});
afterAll(() => ctx.close());

const NEW_PASSWORD = "a-brand-new-password-1";
const post = (url: string, payload: object) => ctx.app.inject({ method: "POST", url, payload });
const request = (email: string) => post("/auth/password-reset/request", { email });
const confirm = (resetToken: string, password = NEW_PASSWORD) =>
  post("/auth/password-reset/confirm", { token: resetToken, password });

const outbox = async () =>
  (await ctx.db.query("SELECT recipient_email, variables FROM notification_outbox WHERE template = 'password_reset' ORDER BY created_at")).rows;

/** What the worker does when it sends the email. */
const issue = (resetId: string) =>
  ctx.app.inject({
    method: "POST",
    url: `/internal/password-resets/${resetId}/link`,
    headers: { "x-internal-token": "test-internal-token-of-at-least-32-characters" },
  });

async function emailedToken() {
  await request(ada.email);
  const rows = await outbox();
  const { resetUrl } = (await issue(rows.at(-1)!.variables.resetId)).json();
  expect(resetUrl).toContain("/reset-password#token=");
  return new URL(resetUrl).hash.slice("#token=".length);
}

const canLogin = async (password: string) => sessionCookie(await login(ctx.app, { email: ada.email, password })) !== undefined;

describe("requesting a reset", () => {
  it("queues one email for a real account", async () => {
    const response = await request("  ADA@Example.com ");
    expect(response.statusCode).toBe(202);
    const rows = await outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0].recipient_email).toBe(ada.email);
  });

  it("answers an unknown email exactly like a known one, and sends nothing", async () => {
    const unknown = await request("nobody@example.com");
    expect(await outbox()).toHaveLength(0);
    const known = await request(ada.email);
    expect([unknown.statusCode, unknown.body]).toEqual([known.statusCode, known.body]);
  });

  it("sends at most one email a minute, and a later one replaces the earlier link", async () => {
    const first = await emailedToken();
    await request(ada.email);
    expect(await outbox()).toHaveLength(1);

    await ctx.db.query("UPDATE password_reset_tokens SET created_at = now() - interval '2 minutes'");
    const second = await emailedToken();
    expect((await confirm(first)).statusCode).toBe(400);
    expect((await confirm(second)).statusCode).toBe(204);
  });

  it("never stores the raw token", async () => {
    const resetToken = await emailedToken();
    const stored = JSON.stringify([
      (await ctx.db.query("SELECT * FROM notification_outbox")).rows,
      (await ctx.db.query("SELECT *, encode(token_hash, 'escape') FROM password_reset_tokens")).rows,
    ]);
    expect(stored).not.toContain(resetToken);
  });
});

describe("confirming a reset", () => {
  it("sets the new password and signs out every session", async () => {
    const other = sessionCookie(await login(ctx.app, { email: ada.email, password: ada.password }))!.value;
    const response = await confirm(await emailedToken());

    expect(response.statusCode).toBe(204);
    expect(sessionCookie(response)?.value).toBe("");
    for (const session of [token, other]) {
      expect((await ctx.app.inject({ url: "/auth/me", cookies: withSession(session) })).statusCode).toBe(401);
    }
    expect(await canLogin(ada.password)).toBe(false);
    expect(await canLogin(NEW_PASSWORD)).toBe(true);
  });

  it("works once, even when two requests arrive together", async () => {
    const resetToken = await emailedToken();
    const results = await Promise.all([confirm(resetToken), confirm(resetToken, "another-password-22")]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([204, 400]);
    expect((await confirm(resetToken)).statusCode).toBe(400);
  });

  it("refuses an expired token, and won't issue a link for an expired request", async () => {
    const resetToken = await emailedToken();
    await ctx.db.query("UPDATE password_reset_tokens SET expires_at = now() - interval '1 second'");
    expect((await confirm(resetToken)).statusCode).toBe(400);
    expect(await canLogin(ada.password)).toBe(true);
    expect((await issue((await outbox())[0].variables.resetId)).statusCode).toBe(404);
  });

  it("refuses made-up tokens and short passwords, leaving the token usable", async () => {
    const resetToken = await emailedToken();
    expect((await confirm("x".repeat(43))).statusCode).toBe(400);
    expect((await confirm(resetToken, "short1")).statusCode).toBe(400);
    expect((await confirm(resetToken)).statusCode).toBe(204);
  });

  it("does not turn two-factor authentication off", async () => {
    await ctx.db.query("INSERT INTO user_totp (user_id, secret_encrypted, enabled_at) SELECT id, '\\x00', now() FROM users");
    await confirm(await emailedToken());
    const response = await login(ctx.app, { email: ada.email, password: NEW_PASSWORD });
    expect(response.json()).toMatchObject({ twoFactorRequired: true });
    expect(sessionCookie(response)).toBeUndefined();
  });
});

it("rate limits reset requests by IP", async () => {
  const limited = await setupTestApp({ LOGIN_RATE_LIMIT: "2" });
  const attempt = () =>
    limited.app.inject({ method: "POST", url: "/auth/password-reset/request", payload: { email: "x@example.com" } });
  await attempt();
  await attempt();
  expect((await attempt()).statusCode).toBe(429);
  await limited.close();
});
