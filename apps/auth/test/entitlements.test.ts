import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { register, sessionCookie, setupTestApp, withSession } from "./helpers.js";

const ctx = await setupTestApp();
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

async function signUp(email: string) {
  const response = await register(ctx.app, { name: "Test User", email, password: "analytical1" });
  const cookies = withSession(sessionCookie(response)!.value);
  const call = (method: "GET" | "POST", url: string, payload?: object) =>
    ctx.app.inject({ method, url, cookies, ...(payload && { payload }) });
  const [organization] = (await call("GET", "/organizations")).json();
  return { call, orgId: organization.id as string };
}
type Client = Awaited<ReturnType<typeof signUp>>;

const invite = (owner: Client, email: string) =>
  owner.call("POST", `/organizations/${owner.orgId}/invitations`, { email, role: "viewer" });
const setPlan = (orgId: string, plan: string) =>
  ctx.db.query("UPDATE organization_subscriptions SET plan_code=$2 WHERE organization_id=$1", [orgId, plan]);
const members = async (orgId: string) =>
  (await ctx.db.query("SELECT 1 FROM memberships WHERE organization_id=$1", [orgId])).rowCount;
const entitlements = (orgId: string, token = "test-internal-token-of-at-least-32-characters") =>
  ctx.app.inject({ url: `/internal/entitlements/${orgId}`, headers: { "x-internal-token": token } });

describe("plan entitlements", () => {
  it("reports the limits stored for the effective plan, only to internal callers", async () => {
    const ada = await signUp("ada@example.com");
    expect((await entitlements(ada.orgId)).json()).toMatchObject({
      planCode: "free",
      entitlements: { agents: 3, workflows: 3, team_members: 2, knowledge_gb: 1 },
    });
    await setPlan(ada.orgId, "pro");
    expect((await entitlements(ada.orgId)).json()).toMatchObject({ planCode: "pro", entitlements: { agents: -1, workflows: 50 } });
    await ctx.db.query("UPDATE organization_subscriptions SET current_period_end=now() - interval '1 day' WHERE organization_id=$1", [ada.orgId]);
    expect((await entitlements(ada.orgId)).json()).toMatchObject({ planCode: "free" });
    expect((await entitlements(ada.orgId, "wrong")).statusCode).toBe(401);
  });

  it("counts members and open invitations against the member limit", async () => {
    const ada = await signUp("ada@example.com");
    expect((await invite(ada, "bob@example.com")).statusCode).toBe(201);
    const refused = await invite(ada, "cy@example.com");
    expect(refused.statusCode).toBe(402);
    expect(refused.json().error).toMatchObject({ code: "PLAN_LIMIT_REACHED", message: expect.stringContaining("Upgrade") });
    // Sending the same person a new link takes no extra seat.
    expect((await invite(ada, "bob@example.com")).statusCode).toBe(201);
    await setPlan(ada.orgId, "starter");
    expect((await invite(ada, "cy@example.com")).statusCode).toBe(201);
  });

  it("lets only one of two concurrent invitations take the last seat", async () => {
    const ada = await signUp("ada@example.com");
    const results = await Promise.all(["bob@example.com", "cy@example.com"].map((email) => invite(ada, email)));
    expect(results.map((result) => result.statusCode).sort()).toEqual([201, 402]);
  });

  it("rechecks on acceptance, including concurrently, and keeps a refused link usable", async () => {
    const ada = await signUp("ada@example.com");
    await setPlan(ada.orgId, "pro");
    const guests: { client: Client; token: string }[] = [];
    for (const email of ["bob@example.com", "cy@example.com"]) {
      const token = (await invite(ada, email)).json().token as string;
      guests.push({ client: await signUp(email), token });
    }
    await setPlan(ada.orgId, "free");

    const accept = (guest: (typeof guests)[number]) => guest.client.call("POST", "/invitations/accept", { token: guest.token });
    const results = await Promise.all(guests.map(accept));
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 402]);
    expect(await members(ada.orgId)).toBe(2);

    await setPlan(ada.orgId, "starter");
    const loser = guests[results.findIndex((result) => result.statusCode === 402)]!;
    expect((await accept(loser)).statusCode).toBe(200);
    expect(await members(ada.orgId)).toBe(3);
  });
});
