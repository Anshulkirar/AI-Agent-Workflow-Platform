import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { priceLlmCall } from "../src/modules/subscriptions/llm-pricing.js";
import { register, setupTestApp } from "./helpers.js";

const RUN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let orgId: string;
let workspaceId: string;

beforeAll(async () => {
  ctx = await setupTestApp();
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  await register(ctx.app);
  const { rows } = await ctx.db.query<{ id: string; organization_id: string }>("SELECT id, organization_id FROM workspaces");
  ({ id: workspaceId, organization_id: orgId } = rows[0]!);
});

const call = (overrides: object = {}, token = "test-internal-token-of-at-least-32-characters") =>
  ctx.app.inject({
    method: "POST",
    url: "/internal/usage/llm",
    headers: { "x-internal-token": token },
    payload: {
      organizationId: orgId, workspaceId, runId: RUN, stepId: "llm-1",
      provider: "anthropic", model: "claude-sonnet-5-5", inputTokens: 10_000, outputTokens: 2_000,
      ...overrides,
    },
  });

const entries = async () =>
  (await ctx.db.query("SELECT credits, balance_after, metadata, workspace_id FROM usage_ledger WHERE category='ai_tokens' ORDER BY created_at")).rows;

describe("model pricing", () => {
  it("prices by model, snapshot and prompt size, rounding each call up", () => {
    expect(priceLlmCall("anthropic", "claude-sonnet-5-5", 10_000, 2_000).credits).toBe(40);
    expect(priceLlmCall("openai", "gpt-4o-mini-2024-07-18", 1_000, 500)).toMatchObject({ credits: 1, listed: true });
    expect(priceLlmCall("anthropic", "claude-haiku-5-5", 100_000, 0).credits).toBe(10);
    expect(priceLlmCall("anthropic", "claude-haiku-5-5", 200_000, 0).credits).toBe(100);
    expect(priceLlmCall("openai", "brand-new-model", 1_000, 1_000)).toMatchObject({ credits: 60, listed: false });
  });
});

describe("POST /internal/usage/llm", () => {
  it("deducts and records a call exactly once, however often it is sent", async () => {
    const responses = await Promise.all([call(), call(), call()]);
    expect(responses.map((response) => response.json().credits)).toEqual([40, 40, 40]);
    expect(responses.filter((response) => !response.json().duplicate)).toHaveLength(1);
    expect(await entries()).toMatchObject([
      { credits: -40, balance_after: 460, workspace_id: workspaceId, metadata: { runId: RUN, stepId: "llm-1", inputTokens: 10_000, outputTokens: 2_000, shortfall: 0 } },
    ]);
    expect((await call({ stepId: "llm-2" })).json()).toMatchObject({ balance: 420 });
  });

  it("takes what is left when a call costs more, never going negative", async () => {
    // 2000 credits against a free plan's 500.
    expect((await call({ inputTokens: 500_000, outputTokens: 100_000 })).json()).toMatchObject({ credits: 500, shortfall: 1500, balance: 0 });
    expect((await call({ stepId: "llm-2" })).json()).toMatchObject({ credits: 0, shortfall: 40, balance: 0 });
    expect((await entries()).map((row) => row.credits)).toEqual([-500, 0]);
  });

  it("requires the internal token", async () => {
    expect((await call({}, "wrong")).statusCode).toBe(401);
    expect(await entries()).toHaveLength(0);
  });
});
