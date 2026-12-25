import { createPool, type Pool } from "@agentflow/db";
import type { AnalyticsReport, OrgRole } from "@agentflow/types";
import type { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { migrate } from "../src/migrate.js";

const url = process.env.EXECUTION_TEST_DATABASE_URL;
const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const WS = "33333333-3333-4333-8333-333333333333";
const WS2 = "44444444-4444-4444-8444-444444444444";
const AGENT = "55555555-5555-4555-8555-555555555555";
const FLOW = "66666666-6666-4666-8666-666666666666";

// Needs a database whose name ends in _test, because it truncates tables.
describe.skipIf(!url || !new URL(url).pathname.endsWith("_test"))("GET /runs/analytics", () => {
  let db: Pool;
  let app: ReturnType<typeof buildApp>;
  let role: OrgRole = "developer";

  beforeAll(async () => {
    await migrate(url!, "up", () => {});
    db = createPool(url!, { max: 8 });
    app = buildApp({
      config: loadConfig({
        INTERNAL_API_TOKEN: "test-internal-token-of-at-least-32-characters",
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        EXECUTION_DATABASE_URL: url!,
        REDIS_URL: "redis://127.0.0.1:1",
      }),
      db,
      redis: {} as Redis,
      resolveMembership: async () => ({ organizationId: ORG, workspaceId: WS, role }),
    });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await db.end();
  });

  beforeEach(async () => {
    role = "developer";
    await db.query("TRUNCATE execution_runs, llm_usage CASCADE");
    vi.stubGlobal("fetch", async () =>
      Response.json({ total: 7, unattributed: 0, byCategory: [{ category: "ai_tokens", credits: 7 }], daily: [] }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  async function run(values: {
    at: string;
    status?: string;
    org?: string;
    workspace?: string;
    source?: string;
    duration?: number;
    tokens?: [number, number];
    code?: string;
  }) {
    const source = values.source ?? AGENT;
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO execution_runs (user_id, organization_id, workspace_id, source_type, source_id, source_name,
         status, created_at, started_at, duration_ms, prompt_tokens, completion_tokens, error_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10, $11, $12) RETURNING id`,
      [ORG, values.org ?? ORG, values.workspace ?? WS, source === FLOW ? "workflow" : "agent", source,
        source === FLOW ? "Flow" : "Agent", values.status ?? "completed", values.at, values.duration ?? 1000,
        values.tokens?.[0] ?? 0, values.tokens?.[1] ?? 0, values.code ?? null],
    );
    return rows[0]!.id;
  }

  const report = async (query = "") => {
    const response = await app.inject({
      url: `/runs/analytics?from=2026-03-01&to=2026-03-03${query}`,
      headers: { "x-user-id": ORG },
    });
    return { status: response.statusCode, body: response.json() as AnalyticsReport };
  };

  it("aggregates the current workspace and fills empty days", async () => {
    const id = await run({ at: "2026-03-01T10:00:00Z", duration: 2000, tokens: [100, 20] });
    await run({ at: "2026-03-01T11:00:00Z", status: "failed", duration: 4000, code: "TIMEOUT" });
    await run({ at: "2026-03-03T11:00:00Z", status: "cancelled", source: FLOW });
    await run({ at: "2026-03-03T12:00:00Z", status: "running" });
    await run({ at: "2026-02-27T12:00:00Z" }); // previous period
    await run({ at: "2026-03-02T12:00:00Z", workspace: WS2 });
    await run({ at: "2026-03-02T12:00:00Z", org: OTHER_ORG });
    await db.query(
      `INSERT INTO llm_usage (run_id, step_id, organization_id, workspace_id, provider, model, input_tokens, output_tokens)
       VALUES ($1, 'llm-1', $2, $3, 'openai', 'gpt-x', 100, 20)`,
      [id, ORG, WS],
    );

    const { status, body } = await report();
    expect(status).toBe(200);
    expect(body.summary).toMatchObject({
      total: 4, completed: 1, failed: 1, cancelled: 1, active: 1,
      successRate: 50, avgDurationMs: 3000, inputTokens: 100, outputTokens: 20,
    });
    expect(body.previous.total).toBe(1);
    expect(body.daily.map((day) => [day.date, day.total])).toEqual([["2026-03-01", 2], ["2026-03-02", 0], ["2026-03-03", 2]]);
    expect(body.sources.map((source) => [source.type, source.total])).toEqual([["agent", 3], ["workflow", 1]]);
    expect(body.models).toEqual([{ provider: "openai", model: "gpt-x", calls: 1, runs: 1, inputTokens: 100, outputTokens: 20 }]);
    expect(body.failures).toEqual([{ code: "TIMEOUT", count: 1 }]);
    expect(body.credits).toMatchObject({ total: 7, previousTotal: 7 });

    expect((await report("&model=gpt-x")).body.summary.total).toBe(1);
    expect((await report(`&sourceId=${FLOW}`)).body.summary.total).toBe(1);
    expect((await report("&sourceType=agent")).body.summary.total).toBe(3);
  });

  it("filters by workspace, never beyond the organization", async () => {
    await run({ at: "2026-03-02T12:00:00Z" });
    await run({ at: "2026-03-02T12:00:00Z", workspace: WS2 });
    await run({ at: "2026-03-02T12:00:00Z", org: OTHER_ORG, workspace: OTHER_ORG });
    expect((await report(`&workspaceId=${WS2}`)).body.summary.total).toBe(1);
    expect((await report("&workspaceId=all")).body.summary.total).toBe(2);
    expect((await report(`&workspaceId=${OTHER_ORG}`)).body.summary.total).toBe(0);
  });

  it("cuts days in the requested time zone", async () => {
    await run({ at: "2026-02-28T20:00:00Z" }); // 1 March in India
    expect((await report()).body.summary.total).toBe(0);
    expect((await report("&timezone=Asia/Kolkata")).body.daily[0]).toMatchObject({ date: "2026-03-01", total: 1 });
  });

  it("still reports runs when billing is down, and validates input and role", async () => {
    vi.stubGlobal("fetch", async () => Promise.reject(new Error("down")));
    expect((await report()).body.credits).toBeNull();
    expect((await report("&timezone=Mars/Base")).status).toBe(400);
    expect((await report("&workspaceId=x")).status).toBe(400);
    role = "member";
    expect((await report()).status).toBe(403);
  });
});
