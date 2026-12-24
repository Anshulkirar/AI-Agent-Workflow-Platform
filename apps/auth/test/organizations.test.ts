import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { register, sessionCookie, setupTestApp, withSession } from "./helpers.js";

const ctx = await setupTestApp();
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

type Method = "GET" | "POST" | "PATCH" | "DELETE";

/** Registers a user and returns a client that sends their session cookie. */
async function signUp(email: string) {
  const response = await register(ctx.app, { name: email.split("@")[0]!.padEnd(2, "x"), email, password: "analytical1" });
  const cookies = withSession(sessionCookie(response)!.value);
  const call = (method: Method, url: string, payload?: object) =>
    ctx.app.inject({ method, url, cookies, ...(payload && { payload }) });
  const [organization] = (await call("GET", "/organizations")).json();
  return {
    id: response.json().user.id as string,
    call,
    orgId: organization.id as string,
    workspaceId: organization.workspaces[0].id as string,
  };
}
type Client = Awaited<ReturnType<typeof signUp>>;

/** Invites `guest` into the owner's organization and accepts as them. */
async function join(owner: Client, guest: Client, email: string, role: string) {
  // These tests are about roles, not the member limit (see entitlements.test.ts).
  await ctx.db.query("UPDATE organization_subscriptions SET plan_code='business' WHERE organization_id=$1", [owner.orgId]);
  const invited = await owner.call("POST", `/organizations/${owner.orgId}/invitations`, { email, role });
  expect(invited.statusCode).toBe(201);
  const accepted = await guest.call("POST", "/invitations/accept", { token: invited.json().token });
  expect(accepted.statusCode).toBe(200);
}

const resolve = (body: object) => ctx.app.inject({ method: "POST", url: "/internal/memberships/resolve", headers: { "x-internal-token": "test-internal-token-of-at-least-32-characters" }, payload: body });

describe("organizations", () => {
  it("gives every new account its own organization and workspace", async () => {
    const ada = await signUp("ada@example.com");
    const list = (await ada.call("GET", "/organizations")).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ role: "owner", memberCount: 1 });
    expect(list[0].workspaces).toEqual([expect.objectContaining({ name: "General", archivedAt: null })]);
  });

  it("creates more organizations and keeps URL names unique", async () => {
    const ada = await signUp("ada@example.com");
    const created = await ada.call("POST", "/organizations", { name: "Engines", slug: "engines" });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ slug: "engines", role: "owner" });
    expect((await ada.call("POST", "/organizations", { name: "Other", slug: "engines" })).statusCode).toBe(409);
    expect((await ada.call("PATCH", `/organizations/${ada.orgId}`, { slug: "engines" })).statusCode).toBe(409);
    expect((await ada.call("GET", "/organizations")).json()).toHaveLength(2);
  });

  it("requires a session", async () => {
    expect((await ctx.app.inject("/organizations")).statusCode).toBe(401);
  });

  it("hides an organization from non-members", async () => {
    const ada = await signUp("ada@example.com");
    const eve = await signUp("eve@example.com");
    const base = `/organizations/${ada.orgId}`;
    for (const response of [
      await eve.call("GET", `${base}/members`),
      await eve.call("PATCH", base, { name: "Taken over" }),
      await eve.call("POST", `${base}/workspaces`, { name: "Mine" }),
      await eve.call("POST", `${base}/invitations`, { email: "x@example.com" }),
      await eve.call("DELETE", `${base}/members/${ada.id}`),
      // Her own organization in the path, Ada's workspace underneath it.
      await eve.call("PATCH", `/organizations/${eve.orgId}/workspaces/${ada.workspaceId}`, { name: "Mine" }),
    ]) {
      expect(response.statusCode).toBe(404);
    }
  });
});

describe("invitations", () => {
  it("is single use and tied to the invited email address", async () => {
    const ada = await signUp("ada@example.com");
    const grace = await signUp("grace@example.com");
    const eve = await signUp("eve@example.com");
    const { token } = (
      await ada.call("POST", `/organizations/${ada.orgId}/invitations`, { email: "Grace@Example.com" })
    ).json();

    const preview = await eve.call("POST", "/invitations/lookup", { token });
    expect(preview.json()).toMatchObject({ email: "grace@example.com", role: "member" });
    expect((await eve.call("POST", "/invitations/accept", { token })).statusCode).toBe(403);

    expect((await grace.call("POST", "/invitations/accept", { token })).statusCode).toBe(200);
    expect((await grace.call("POST", "/invitations/accept", { token })).statusCode).toBe(404);
    expect((await ada.call("GET", `/organizations/${ada.orgId}/members`)).json()).toHaveLength(2);
    expect((await ada.call("GET", `/organizations/${ada.orgId}/invitations`)).json()).toEqual([]);
  });

  it("voids the old link when re-inviting, when revoked and when expired", async () => {
    const ada = await signUp("ada@example.com");
    const grace = await signUp("grace@example.com");
    const invite = async () =>
      (await ada.call("POST", `/organizations/${ada.orgId}/invitations`, { email: "grace@example.com" })).json();
    const accept = async (token: string) => (await grace.call("POST", "/invitations/accept", { token })).statusCode;

    const first = await invite();
    const second = await invite();
    expect(await accept(first.token)).toBe(404);

    await ada.call("DELETE", `/organizations/${ada.orgId}/invitations/${second.id}`);
    expect(await accept(second.token)).toBe(404);

    const third = await invite();
    await ctx.db.query("UPDATE invitations SET expires_at = now() - interval '1 minute'");
    expect(await accept(third.token)).toBe(404);
  });

  it("cannot grant the owner role or invite an existing member", async () => {
    const ada = await signUp("ada@example.com");
    const url = `/organizations/${ada.orgId}/invitations`;
    expect((await ada.call("POST", url, { email: "x@example.com", role: "owner" })).statusCode).toBe(400);
    expect((await ada.call("POST", url, { email: "ada@example.com" })).statusCode).toBe(409);
  });
});

describe("membership management", () => {
  it("enforces the role hierarchy and always keeps an owner", async () => {
    const owner = await signUp("owner@example.com");
    const admin = await signUp("admin@example.com");
    const viewer = await signUp("viewer@example.com");
    await join(owner, admin, "admin@example.com", "admin");
    await join(owner, viewer, "viewer@example.com", "viewer");
    const member = (id: string) => `/organizations/${owner.orgId}/members/${id}`;

    expect((await viewer.call("PATCH", member(viewer.id), { role: "admin" })).statusCode).toBe(403);
    expect((await viewer.call("GET", `/organizations/${owner.orgId}/invitations`)).statusCode).toBe(403);
    expect((await admin.call("PATCH", member(admin.id), { role: "owner" })).statusCode).toBe(403);
    expect((await admin.call("PATCH", member(owner.id), { role: "member" })).statusCode).toBe(403);
    expect((await admin.call("DELETE", member(owner.id))).statusCode).toBe(403);
    expect((await admin.call("PATCH", member(viewer.id), { role: "member" })).statusCode).toBe(204);

    // The only owner can neither leave nor step down until there is a second one.
    expect((await owner.call("DELETE", member(owner.id))).statusCode).toBe(409);
    expect((await owner.call("PATCH", member(owner.id), { role: "admin" })).statusCode).toBe(409);
    expect((await owner.call("PATCH", member(admin.id), { role: "owner" })).statusCode).toBe(204);
    expect((await owner.call("DELETE", member(owner.id))).statusCode).toBe(204);
  });

  it("cuts access and voids open invitations the moment someone is removed", async () => {
    const owner = await signUp("owner@example.com");
    const admin = await signUp("admin@example.com");
    await join(owner, admin, "admin@example.com", "admin");
    const planted = await admin.call("POST", `/organizations/${owner.orgId}/invitations`, {
      email: "alt@example.com",
      role: "admin",
    });
    const scope = { userId: admin.id, organizationId: owner.orgId, workspaceId: owner.workspaceId };
    expect((await resolve(scope)).json()).toMatchObject({ role: "admin" });

    await owner.call("DELETE", `/organizations/${owner.orgId}/members/${admin.id}`);

    expect((await resolve(scope)).statusCode).toBe(403);
    const alt = await signUp("alt@example.com");
    expect((await alt.call("POST", "/invitations/accept", { token: planted.json().token })).statusCode).toBe(404);
  });
});

describe("role permissions", () => {
  it("assigns the developer role and limits organization management to admins and owners", async () => {
    const owner = await signUp("owner@example.com");
    const developer = await signUp("dev@example.com");
    await join(owner, developer, "dev@example.com", "developer");
    const base = `/organizations/${owner.orgId}`;
    const scope = { userId: developer.id, organizationId: owner.orgId, workspaceId: owner.workspaceId };
    expect((await resolve(scope)).json()).toMatchObject({ role: "developer" });

    expect((await developer.call("GET", `${base}/members`)).statusCode).toBe(200);
    for (const response of [
      await developer.call("PATCH", base, { name: "Renamed" }),
      await developer.call("POST", `${base}/workspaces`, { name: "Mine" }),
      await developer.call("GET", `${base}/invitations`),
      await developer.call("POST", `${base}/invitations`, { email: "x@example.com" }),
      await developer.call("PATCH", `${base}/members/${developer.id}`, { role: "admin" }),
      await developer.call("DELETE", `${base}/members/${owner.id}`),
    ]) {
      expect(response.statusCode).toBe(403);
    }

    expect((await owner.call("PATCH", `${base}/members/${developer.id}`, { role: "viewer" })).statusCode).toBe(204);
    expect((await resolve(scope)).json()).toMatchObject({ role: "viewer" });
    expect((await owner.call("PATCH", `${base}/members/${developer.id}`, { role: "superuser" })).statusCode).toBe(400);
  });
});

describe("workspaces and membership resolution", () => {
  it("resolves the default scope and rejects mismatched ids", async () => {
    const ada = await signUp("ada@example.com");
    const eve = await signUp("eve@example.com");
    expect((await resolve({ userId: ada.id })).json()).toEqual({
      organizationId: ada.orgId,
      workspaceId: ada.workspaceId,
      role: "owner",
    });
    expect((await resolve({ userId: eve.id, workspaceId: ada.workspaceId })).statusCode).toBe(403);
    expect((await resolve({ userId: eve.id, organizationId: eve.orgId, workspaceId: ada.workspaceId })).statusCode).toBe(403);
    expect((await resolve({ userId: ada.id, organizationId: eve.orgId })).statusCode).toBe(403);
  });

  it("archives instead of deleting, and keeps at least one workspace open", async () => {
    const ada = await signUp("ada@example.com");
    const base = `/organizations/${ada.orgId}/workspaces`;
    expect((await ada.call("PATCH", `${base}/${ada.workspaceId}`, { archived: true })).statusCode).toBe(409);

    const staging = (await ada.call("POST", base, { name: "Staging" })).json();
    expect((await ada.call("POST", base, { name: "staging" })).statusCode).toBe(409);
    expect((await ada.call("PATCH", `${base}/${staging.id}`, { archived: true })).statusCode).toBe(200);

    const scope = { userId: ada.id, organizationId: ada.orgId, workspaceId: staging.id };
    expect((await resolve(scope)).statusCode).toBe(403);
    expect((await ada.call("PATCH", `${base}/${staging.id}`, { archived: false })).json().archivedAt).toBeNull();
    expect((await resolve(scope)).statusCode).toBe(200);
  });
});
