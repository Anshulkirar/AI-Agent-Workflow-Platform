import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMeteringService } from "../src/modules/subscriptions/metering.service.js";
import { register, setupTestApp } from "./helpers.js";

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let metering: ReturnType<typeof createMeteringService>;
let orgId: string;
let workspaceId: string;

beforeAll(async () => {
  ctx = await setupTestApp();
  metering = createMeteringService(ctx.db);
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  await register(ctx.app);
  const { rows } = await ctx.db.query<{ id: string; organization_id: string }>("SELECT id, organization_id FROM workspaces");
  ({ id: workspaceId, organization_id: orgId } = rows[0]!);
});

const charge = (key: string, credits = 1, workspace = workspaceId) =>
  metering.deduct(orgId, key, "agent_execution", credits, "", {}, workspace);

const charges = async () => (await metering.history(orgId)).filter((row) => row.category === "agent_execution");

const balance = async () => (await metering.account(orgId))!.balance_credits as number;

describe("credit ledger", () => {
  it("charges a key once, recorded against the workspace", async () => {
    const start = await balance();
    expect((await charge("run:a")).duplicate).toBe(false);
    expect((await charge("run:a")).duplicate).toBe(true);
    expect(await balance()).toBe(start - 1);
    expect(await charges()).toMatchObject([{ workspace_id: workspaceId, credits: -1 }]);
  });

  it("charges once when the same key arrives concurrently", async () => {
    const start = await balance();
    const results = await Promise.all([1, 2, 3, 4].map(() => charge("run:a")));
    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
    expect(await balance()).toBe(start - 1);
  });

  it("never overdraws, and a refused charge leaves no trace", async () => {
    await metering.account(orgId);
    await ctx.db.query("UPDATE usage_accounts SET balance_credits=1 WHERE organization_id=$1", [orgId]);
    const results = await Promise.allSettled([charge("run:a"), charge("run:b")]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await balance()).toBe(0);
    expect(await charges()).toHaveLength(1);
  });

  it("refuses a workspace that belongs to another organization", async () => {
    const start = await balance();
    await expect(charge("run:a", 1, "00000000-0000-4000-8000-000000000000")).rejects.toMatchObject({ statusCode: 404 });
    expect(await balance()).toBe(start);
  });
});
