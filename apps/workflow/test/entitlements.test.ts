import type { ResolveEntitlements } from "@agentflow/tenancy";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { workflow, headers, setupTestApp } from "./helpers.js";

let max = 3;
let authDown = false;
const resolveEntitlements: ResolveEntitlements = async () => {
  if (authDown) throw new Error("auth is down");
  return { planCode: "free", planName: "Free", entitlements: { workflows: max } };
};
const ctx = await setupTestApp([], resolveEntitlements);
beforeEach(async () => {
  max = 3;
  authDown = false;
  await ctx.reset();
});
afterAll(() => ctx.close());

const create = (userId?: string) =>
  ctx.app.inject({ method: "POST", url: "/workflows", headers: headers(userId), payload: workflow });
const count = async () => (await ctx.db.query("SELECT 1 FROM workflows")).rowCount;

describe("plan limit on workflows", () => {
  it("refuses one more than the plan allows, and allows it after an upgrade or a delete", async () => {
    const first = await create();
    await create();
    await create();
    const refused = await create();
    expect(refused.statusCode).toBe(402);
    expect(refused.json().error).toEqual({
      code: "PLAN_LIMIT_REACHED",
      message: "Your Free plan allows 3 workflows per workspace. Upgrade your plan to add more.",
    });
    await ctx.app.inject({ method: "DELETE", url: `/workflows/${first.json().id}`, headers: headers() });
    expect((await create()).statusCode).toBe(201);
    max = 4;
    expect((await create()).statusCode).toBe(201);
    max = -1;
    expect((await create()).statusCode).toBe(201);
  });

  it("holds under concurrent requests", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => create()));
    expect(results.filter((result) => result.statusCode === 201)).toHaveLength(3);
    expect(results.filter((result) => result.statusCode === 402)).toHaveLength(7);
    expect(await count()).toBe(3);
  });

  it("counts each workspace separately", async () => {
    for (let index = 0; index < 3; index++) await create();
    expect((await create("22222222-2222-4222-8222-222222222222")).statusCode).toBe(201);
  });

  it("creates nothing when the plan can't be checked", async () => {
    authDown = true;
    expect((await create()).statusCode).toBe(503);
    expect(await count()).toBe(0);
  });
});
