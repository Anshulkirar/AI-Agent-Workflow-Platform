// Runs against the tools test database, with the provider's endpoints faked.
import { createPool } from "@agentflow/db";
import type { OrgRole } from "@agentflow/types";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { migrate } from "../src/migrate.js";

const url = process.env.TOOLS_TEST_DATABASE_URL;
const enabled = Boolean(url && new URL(url).pathname.endsWith("_test"));

const ADA = "11111111-1111-4111-8111-111111111111";
const EVE = "22222222-2222-4222-8222-222222222222";
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WORKSPACE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe.runIf(enabled)("OAuth integrations", async () => {
  const config = loadConfig({
    INTERNAL_API_TOKEN: "test-internal-token-of-at-least-32-characters",
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    TOOLS_DATABASE_URL: url ?? "postgres://unused@127.0.0.1/unused",
    TOOL_CREDENTIALS_KEY: "test-only-key-of-at-least-32-characters",
    APP_URL: "https://app.example.com",
    OAUTH_GOOGLE_CLIENT_ID: "google-id",
    OAUTH_GOOGLE_CLIENT_SECRET: "google-secret",
  });
  const db = createPool(config.TOOLS_DATABASE_URL);
  let role: OrgRole = "admin";
  const app = buildApp({ config, db, resolveMembership: async () => ({ organizationId: ORG, workspaceId: WORKSPACE, role }) });
  if (enabled) await migrate(config.TOOLS_DATABASE_URL, "up", () => {});

  const granted = "openid email https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/gmail.readonly";
  const calls: Array<{ url: string; body: string }> = [];
  let refreshFails = false;

  beforeEach(async () => {
    role = "admin";
    refreshFails = false;
    calls.length = 0;
    await db.query("TRUNCATE oauth_connections, oauth_states");
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const target = String(input);
      const body = String(init?.body ?? "");
      calls.push({ url: target, body });
      if (target.endsWith("/token")) {
        const refresh = body.includes("grant_type=refresh_token");
        if (refresh && refreshFails) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({ access_token: refresh ? "access-2" : "access-1", ...(!refresh && { refresh_token: "refresh-1" }), expires_in: 3600, scope: granted });
      }
      if (target.endsWith("/userinfo")) return Response.json({ sub: "g-1", email: "ada@example.com" });
      return Response.json({});
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    await app.close();
    await db.end();
  });

  const call = (method: "GET" | "POST" | "DELETE", path: string, payload?: object, userId = ADA) =>
    app.inject({ method, url: `/tools/integrations${path}`, headers: { "x-user-id": userId }, ...(payload && { payload }) });
  const start = async (id: string) => new URL((await call("POST", `/${id}/authorize`, { scopes: [] })).json().url);
  const connect = async (id: string) => {
    const state = (await start(id)).searchParams.get("state");
    return call("POST", "/callback", { state, code: "the-code" });
  };

  it("sends the user to the provider with state, PKCE and the registered redirect", async () => {
    const target = await start("google-drive");
    expect(target.origin).toBe("https://accounts.google.com");
    expect(Object.fromEntries(target.searchParams)).toMatchObject({
      client_id: "google-id",
      redirect_uri: "https://app.example.com/integrations/callback",
      response_type: "code",
      code_challenge_method: "S256",
      access_type: "offline",
    });
    expect(target.toString()).not.toContain("google-secret");
  });

  it("stores tokens encrypted and never returns them", async () => {
    expect((await connect("google-drive")).json()).toEqual({ integrationId: "google-drive", accountName: "ada@example.com" });
    expect(calls[0]!.body).toContain("code_verifier=");
    const stored = JSON.stringify((await db.query("SELECT * FROM oauth_connections")).rows);
    const listed = (await call("GET", "")).body;
    for (const text of [stored, listed]) {
      expect(text).not.toContain("access-1");
      expect(text).not.toContain("refresh-1");
    }
    expect(JSON.parse(listed).find((item: { id: string }) => item.id === "google-drive").connection).toMatchObject({ accountName: "ada@example.com", scopes: ["read"] });
  });

  it("accepts a state once, only from the user who started it", async () => {
    const state = (await start("google-drive")).searchParams.get("state");
    expect((await call("POST", "/callback", { state, code: "c" }, EVE)).statusCode).toBe(400);
    expect((await call("POST", "/callback", { state, code: "c" })).statusCode).toBe(200);
    expect((await call("POST", "/callback", { state, code: "c" })).statusCode).toBe(400);
  });

  it("refuses a connection missing a required permission", async () => {
    const response = await connect("google-calendar");
    expect(response.statusCode).toBe(400);
    expect((await db.query("SELECT 1 FROM oauth_connections")).rowCount).toBe(0);
  });

  it("refreshes an expired token, and reports revoked access", async () => {
    await connect("google-drive");
    await db.query("UPDATE oauth_connections SET expires_at = now()");
    expect((await call("POST", "/google-drive/test")).json()).toEqual({ ok: true, error: null });
    expect(calls.some((item) => item.body.includes("refresh_token=refresh-1"))).toBe(true);

    refreshFails = true;
    await db.query("UPDATE oauth_connections SET expires_at = now()");
    expect((await call("POST", "/google-drive/test")).json()).toMatchObject({ ok: false, error: expect.stringContaining("Reconnect") });
  });

  it("revokes at the provider only when no other connection uses the account", async () => {
    await connect("google-drive");
    await connect("gmail");
    const revoked = () => calls.filter((item) => item.url.endsWith("/revoke")).length;
    expect((await call("DELETE", "/gmail")).statusCode).toBe(204);
    expect(revoked()).toBe(0);
    expect((await call("DELETE", "/google-drive")).statusCode).toBe(204);
    expect(revoked()).toBe(1);
  });

  it("is limited to those who manage integrations, and to configured providers", async () => {
    expect((await call("POST", "/github/authorize", {})).statusCode).toBe(409);
    expect((await call("POST", "/__proto__/authorize", {})).statusCode).toBe(404);
    role = "developer";
    expect((await call("GET", "")).statusCode).toBe(403);
  });
});
