import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { register, sessionCookie, setupTestApp, withSession } from "./helpers.js";

const ctx = await setupTestApp();
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

async function signUp() {
  const response = await register(ctx.app);
  const cookies = withSession(sessionCookie(response)!.value);
  const [organization] = (await ctx.app.inject({ url: "/organizations", cookies })).json();
  const base = `/organizations/${organization.id}/workspaces/${organization.workspaces[0].id}/api-keys`;
  return { id: response.json().user.id as string, orgId: organization.id as string, cookies, base };
}

const verify = (key: string) =>
  ctx.app.inject({
    method: "POST",
    url: "/internal/api-keys/verify",
    headers: { "x-internal-token": "test-internal-token-of-at-least-32-characters" },
    payload: { key },
  });

const body = { name: "Backend", scopes: ["agents:run"], expiresInDays: 30 };

describe("API keys", () => {
  it("shows the secret once, stores only its hash and counts usage", async () => {
    const { cookies, base, id, orgId } = await signUp();
    const created = await ctx.app.inject({ method: "POST", url: base, cookies, payload: body });
    expect(created.statusCode).toBe(201);
    const { secret } = created.json();
    expect(secret).toMatch(/^af_live_[A-Za-z0-9_-]{43}$/);
    const { rows } = await ctx.db.query("SELECT * FROM api_keys");
    expect(JSON.stringify(rows)).not.toContain(secret);

    expect((await verify(secret)).json()).toMatchObject({ userId: id, organizationId: orgId, scopes: ["agents:run"] });
    await verify(secret);
    const listed = await ctx.app.inject({ url: base, cookies });
    expect(listed.json()).toEqual([expect.objectContaining({ name: "Backend", requests30d: 2, lastUsedAt: expect.any(String) })]);
    expect(listed.body).not.toContain(secret);
    expect(listed.body).not.toMatch(/hash|secret/i);
  });

  it("stops working when revoked, expired or its creator loses access", async () => {
    const { cookies, base, id } = await signUp();
    const create = async (name: string) =>
      (await ctx.app.inject({ method: "POST", url: base, cookies, payload: { ...body, name } })).json();

    const revoked = await create("revoked");
    expect((await ctx.app.inject({ method: "DELETE", url: `${base}/${revoked.id}`, cookies })).statusCode).toBe(204);
    expect((await verify(revoked.secret)).statusCode).toBe(401);

    const expired = await create("expired");
    await ctx.db.query("UPDATE api_keys SET expires_at = now() WHERE id = $1", [expired.id]);
    expect((await verify(expired.secret)).statusCode).toBe(401);

    const orphaned = await create("orphaned");
    await ctx.db.query("UPDATE users SET suspended_at = now() WHERE id = $1", [id]);
    expect((await verify(orphaned.secret)).statusCode).toBe(401);
    await ctx.db.query("UPDATE users SET suspended_at = NULL");
    await ctx.db.query("DELETE FROM memberships");
    expect((await verify(orphaned.secret)).statusCode).toBe(401);
  });

  it("validates input and limits management to permitted members", async () => {
    const { cookies, base, id } = await signUp();
    const post = (payload: object) => ctx.app.inject({ method: "POST", url: base, cookies, payload });
    expect((await post({ name: "Bad scope", scopes: ["billing:manage"] })).statusCode).toBe(400);
    expect((await post(body)).statusCode).toBe(201);
    expect((await post({ ...body, name: "backend" })).statusCode).toBe(409);
    expect((await ctx.app.inject(base)).statusCode).toBe(401);
    await ctx.db.query("UPDATE memberships SET role = 'member' WHERE user_id = $1", [id]);
    expect((await ctx.app.inject({ url: base, cookies })).statusCode).toBe(403);
  });
});
