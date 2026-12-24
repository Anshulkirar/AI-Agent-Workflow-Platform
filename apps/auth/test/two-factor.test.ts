import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { base32Encode, decryptSecret, encryptSecret, matchTotp, totpCode, totpStep } from "../src/modules/two-factor/totp.js";
import { ada, login, registerAndGetToken, sessionCookie, setupTestApp, withSession } from "./helpers.js";

const ctx = await setupTestApp();
let token: string;
beforeEach(async () => {
  await ctx.reset();
  token = await registerAndGetToken(ctx.app);
});
afterAll(() => ctx.close());

const post = (url: string, payload: object, session: string | null = token) =>
  ctx.app.inject({ method: "POST", url, payload, cookies: session ? withSession(session) : {} });

function base32Decode(text: string) {
  let bits = "";
  for (const char of text) bits += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char).toString(2).padStart(5, "0");
  return Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
}

/** A valid code `offset` steps from now; -1, 0 and 1 are accepted, each once and only in order. */
const codeFor = (secret: string, offset = 0) => totpCode(base32Decode(secret), totpStep() + offset);
const wrongCode = (secret: string) => {
  const valid = new Set([-1, 0, 1, 2].map((offset) => codeFor(secret, offset)));
  return ["000000", "111111", "222222", "333333", "444444"].find((code) => !valid.has(code))!;
};

async function enableTotp() {
  const setup = (await post("/auth/2fa/setup", { password: ada.password })).json();
  // The previous step, so that sign-in below can still use the current one.
  const enabled = await post("/auth/2fa/enable", { code: codeFor(setup.secret, -1) });
  expect(enabled.statusCode).toBe(200);
  return { secret: setup.secret as string, recoveryCodes: enabled.json().recoveryCodes as string[] };
}

async function challenge() {
  const response = await login(ctx.app, { email: ada.email, password: ada.password });
  expect(response.json()).toMatchObject({ twoFactorRequired: true });
  expect(sessionCookie(response)).toBeUndefined();
  return response.json().challengeToken as string;
}

const secondStep = (body: object) => post("/auth/login/2fa", body, null);
const errorCode = (response: LightMyRequestResponse) => response.json().error.code;
const actions = async () =>
  (await ctx.db.query<{ action: string }>("SELECT action FROM platform_audit_logs ORDER BY created_at")).rows.map((r) => r.action);

describe("TOTP primitives", () => {
  it("matches the RFC 6238 test vector and allows one step of clock drift", () => {
    const secret = Buffer.from("12345678901234567890");
    expect(totpCode(secret, totpStep(59_000))).toBe("287082");
    expect(base32Encode(secret)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(matchTotp(secret, "287082", 89_000)).toBe(1);
    expect(matchTotp(secret, "287082", 149_000)).toBeNull();
    expect(matchTotp(secret, "28708a", 59_000)).toBeNull();
  });

  it("encrypts a secret so only the same key and user can read it", () => {
    const secret = Buffer.from("12345678901234567890");
    const stored = encryptSecret(secret, "k".repeat(32), "user-1");
    expect(stored.includes(secret)).toBe(false);
    expect(decryptSecret(stored, "k".repeat(32), "user-1")).toEqual(secret);
    expect(() => decryptSecret(stored, "x".repeat(32), "user-1")).toThrow();
    expect(() => decryptSecret(stored, "k".repeat(32), "user-2")).toThrow();
  });
});

describe("enrollment", () => {
  it("needs a session and the password", async () => {
    expect((await post("/auth/2fa/setup", { password: ada.password }, null)).statusCode).toBe(401);
    const wrong = await post("/auth/2fa/setup", { password: "not-the-password1" });
    expect(wrong.statusCode).toBe(403);
    expect((await ctx.db.query("SELECT 1 FROM user_totp")).rowCount).toBe(0);
  });

  it("returns a provisioning URI and QR image, and stores the secret encrypted", async () => {
    const response = await post("/auth/2fa/setup", { password: ada.password });
    const setup = response.json();
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(setup.otpauthUri).toContain(`secret=${setup.secret}`);
    expect(setup.qrCode).toMatch(/^data:image\/png;base64,/);
    const { rows } = await ctx.db.query("SELECT secret_encrypted FROM user_totp");
    expect(rows[0].secret_encrypted.includes(base32Decode(setup.secret))).toBe(false);
  });

  it("stays off until a correct code is verified", async () => {
    const { secret } = (await post("/auth/2fa/setup", { password: ada.password })).json();
    expect(errorCode(await post("/auth/2fa/enable", { code: wrongCode(secret) }))).toBe("INVALID_TWO_FACTOR_CODE");
    const response = await login(ctx.app, { email: ada.email, password: ada.password });
    expect(sessionCookie(response)).toBeDefined();
  });

  it("expires an unfinished setup", async () => {
    const { secret } = (await post("/auth/2fa/setup", { password: ada.password })).json();
    await ctx.db.query("UPDATE user_totp SET created_at = now() - interval '11 minutes'");
    expect((await post("/auth/2fa/enable", { code: codeFor(secret) })).statusCode).toBe(409);
  });

  it("gives ten recovery codes, stored only as hashes, and signs out other sessions", async () => {
    const other = sessionCookie(await login(ctx.app, { email: ada.email, password: ada.password }))!.value;
    const { recoveryCodes } = await enableTotp();

    expect(new Set(recoveryCodes).size).toBe(10);
    const { rows } = await ctx.db.query("SELECT code_hash FROM user_recovery_codes");
    expect(rows).toHaveLength(10);
    for (const row of rows) expect(row.code_hash).toHaveLength(32);
    const me = (session: string) => ctx.app.inject({ url: "/auth/me", cookies: withSession(session) });
    expect((await me(other)).statusCode).toBe(401);
    expect((await me(token)).statusCode).toBe(200);
    expect((await ctx.app.inject({ url: "/auth/2fa", cookies: withSession(token) })).json())
      .toMatchObject({ enabled: true, recoveryCodesRemaining: 10 });
    // Turning it on again would replace the secret without proof of the current one.
    expect((await post("/auth/2fa/setup", { password: ada.password })).statusCode).toBe(409);
  });
});

describe("signing in", () => {
  it("gives a session only after a valid code", async () => {
    const { secret } = await enableTotp();
    const challengeToken = await challenge();

    // The challenge is not a session.
    expect((await ctx.app.inject({ url: "/auth/me", cookies: withSession(challengeToken) })).statusCode).toBe(401);
    const wrong = await secondStep({ challengeToken, code: wrongCode(secret) });
    expect(wrong.statusCode).toBe(401);
    expect(sessionCookie(wrong)).toBeUndefined();

    const right = await secondStep({ challengeToken, code: codeFor(secret) });
    expect(right.statusCode).toBe(200);
    expect(right.json().user.email).toBe(ada.email);
    expect(sessionCookie(right)).toMatchObject({ httpOnly: true });
    expect(errorCode(await secondStep({ challengeToken, code: codeFor(secret, 1) }))).toBe("TWO_FACTOR_CHALLENGE_EXPIRED");
  });

  it("ignores any claim from the client that the code was checked", async () => {
    await enableTotp();
    const response = await login(ctx.app, { email: ada.email, password: ada.password, twoFactorVerified: true, code: "123456" });
    expect(sessionCookie(response)).toBeUndefined();
  });

  it("refuses a code that was already used", async () => {
    const { secret } = await enableTotp();
    const code = codeFor(secret);
    expect((await secondStep({ challengeToken: await challenge(), code })).statusCode).toBe(200);
    expect((await secondStep({ challengeToken: await challenge(), code })).statusCode).toBe(401);
  });

  it("refuses an expired challenge", async () => {
    const { secret } = await enableTotp();
    const challengeToken = await challenge();
    await ctx.db.query("UPDATE login_challenges SET expires_at = now() - interval '1 second'");
    expect(errorCode(await secondStep({ challengeToken, code: codeFor(secret) }))).toBe("TWO_FACTOR_CHALLENGE_EXPIRED");
  });

  it("stops a challenge after five guesses", async () => {
    const { secret } = await enableTotp();
    const challengeToken = await challenge();
    for (let i = 0; i < 5; i++) await secondStep({ challengeToken, code: wrongCode(secret) });
    expect(errorCode(await secondStep({ challengeToken, code: codeFor(secret) }))).toBe("TWO_FACTOR_CHALLENGE_EXPIRED");
  });

  it("locks the account after ten wrong guesses, even with parallel requests and new challenges", async () => {
    const { secret } = await enableTotp();
    const tokens = [await challenge(), await challenge(), await challenge()];
    const guesses = tokens.flatMap((challengeToken) =>
      Array.from({ length: 5 }, () => secondStep({ challengeToken, code: wrongCode(secret) })),
    );
    const statuses = (await Promise.all(guesses)).map((r) => r.statusCode);
    expect(statuses.filter((status) => status === 401)).toHaveLength(10);
    expect(statuses.filter((status) => status === 429)).toHaveLength(5);
    expect((await secondStep({ challengeToken: await challenge(), code: codeFor(secret) })).statusCode).toBe(429);

    await ctx.db.query("UPDATE user_totp SET locked_until = now() - interval '1 second'");
    expect((await secondStep({ challengeToken: await challenge(), code: codeFor(secret) })).statusCode).toBe(200);
  });

  it("rate limits the second step by IP", async () => {
    const limited = await setupTestApp({ LOGIN_RATE_LIMIT: "2" });
    const attempt = () =>
      limited.app.inject({ method: "POST", url: "/auth/login/2fa", payload: { challengeToken: "x", code: "123456" } });
    await attempt();
    await attempt();
    expect((await attempt()).statusCode).toBe(429);
    await limited.close();
  });
});

describe("recovery and disable", () => {
  it("signs in with a recovery code exactly once, however it is typed", async () => {
    const { recoveryCodes } = await enableTotp();
    const typed = recoveryCodes[0]!.toUpperCase().replaceAll("-", " ");
    const first = await secondStep({ challengeToken: await challenge(), recoveryCode: typed });
    expect(first.statusCode).toBe(200);
    expect(sessionCookie(first)).toBeDefined();
    const again = await secondStep({ challengeToken: await challenge(), recoveryCode: recoveryCodes[0] });
    expect(again.statusCode).toBe(401);
  });

  it("needs both the password and a second factor to turn 2FA off", async () => {
    const { secret, recoveryCodes } = await enableTotp();
    expect((await post("/auth/2fa/disable", { password: ada.password })).statusCode).toBe(400);
    expect((await post("/auth/2fa/disable", { password: "not-the-password1", code: codeFor(secret) })).statusCode).toBe(403);
    expect((await post("/auth/2fa/disable", { password: ada.password, code: wrongCode(secret) })).statusCode).toBe(401);
    expect((await post("/auth/2fa/disable", { password: ada.password, recoveryCode: recoveryCodes[1] })).statusCode).toBe(204);
    expect(sessionCookie(await login(ctx.app, { email: ada.email, password: ada.password }))).toBeDefined();
    expect((await ctx.db.query("SELECT 1 FROM user_recovery_codes")).rowCount).toBe(0);
  });

  it("replaces recovery codes only after reauthentication", async () => {
    const { secret, recoveryCodes } = await enableTotp();
    expect((await post("/auth/2fa/recovery-codes", { password: "not-the-password1", code: codeFor(secret) })).statusCode).toBe(403);
    const response = await post("/auth/2fa/recovery-codes", { password: ada.password, code: codeFor(secret) });
    expect(response.json().recoveryCodes).toHaveLength(10);
    const old = await secondStep({ challengeToken: await challenge(), recoveryCode: recoveryCodes[0] });
    expect(old.statusCode).toBe(401);
  });

  it("writes an audit trail without secrets or codes", async () => {
    const { secret, recoveryCodes } = await enableTotp();
    await secondStep({ challengeToken: await challenge(), code: wrongCode(secret) });
    await secondStep({ challengeToken: await challenge(), recoveryCode: recoveryCodes[0] });
    await post("/auth/2fa/disable", { password: ada.password, code: codeFor(secret) });

    expect(await actions()).toEqual(expect.arrayContaining([
      "auth.2fa.setup_started", "auth.2fa.enabled", "auth.2fa.code_rejected",
      "auth.2fa.recovery_code_used", "auth.2fa.login_recovered", "auth.2fa.disabled",
    ]));
    const log = JSON.stringify((await ctx.db.query("SELECT * FROM platform_audit_logs")).rows);
    expect(log).not.toContain(secret);
    expect(log).not.toContain(recoveryCodes[0]);
  });
});
