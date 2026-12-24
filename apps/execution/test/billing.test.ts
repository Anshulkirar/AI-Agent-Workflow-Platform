import type { Pool } from "@agentflow/db";
import type { Redis } from "ioredis";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const USER = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const RUN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

// Holds at most the runs inserted, found again by idempotency key.
let runs: Array<{ key: unknown; row: object }> = [];
let queued: string[] = [];
let calls: string[] = [];
let balance = 10;

const db = {
  query: async (sql: string, values: unknown[] = []) => {
    if (sql.includes("INSERT INTO execution_runs")) {
      const row = { id: RUN, user_id: USER, source_type: values[1], source_id: values[2], status: "queued", queued_at: new Date(), created_at: new Date(), updated_at: new Date() };
      runs.push({ key: values[11], row });
      return { rows: [row] };
    }
    if (sql.includes("idempotency_key = $4")) return { rows: runs.filter((run) => run.key === values[3]).map((run) => run.row) };
    return { rows: [] };
  },
} as unknown as Pool;

const app = buildApp({
  config: loadConfig({
    INTERNAL_API_TOKEN: "test-internal-token-of-at-least-32-characters",
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    EXECUTION_DATABASE_URL: "postgres://unused@127.0.0.1/unused",
    REDIS_URL: "redis://127.0.0.1:1",
  }),
  db,
  redis: { rpush: async (_key: string, id: string) => queued.push(id) } as unknown as Redis,
  resolveMembership: async () => ({ organizationId: USER, workspaceId: USER, role: "developer" }),
});

beforeEach(() => {
  runs = [];
  queued = [];
  calls = [];
  balance = 10;
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(url);
    return Response.json(url.includes("/internal/usage/")
      ? { balance_credits: balance, period_end: new Date(Date.now() + 86_400_000) }
      : { name: "Agent" });
  });
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => app.close());

const start = (key?: string) =>
  app.inject({
    method: "POST",
    url: "/runs",
    headers: { "x-user-id": USER, ...(key && { "idempotency-key": key }) },
    payload: { sourceType: "agent", sourceId: AGENT, input: "hi" },
  });

describe("billing at run creation", () => {
  it("queues the run and leaves the charge to the worker", async () => {
    expect((await start()).statusCode).toBe(201);
    expect(queued).toEqual([RUN]);
    expect(calls.filter((url) => url.endsWith("/usage/deduct"))).toEqual([]);
  });

  it("returns the same run for a repeated Idempotency-Key, even once credits are gone", async () => {
    expect((await start("k1")).statusCode).toBe(201);
    balance = 0;
    const replay = await start("k1");
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(RUN);
    expect(queued).toHaveLength(1);
  });

  it("creates nothing when the organization cannot pay", async () => {
    balance = 0;
    expect((await start()).statusCode).toBe(402);
    expect(runs).toHaveLength(0);
    expect(queued).toHaveLength(0);
  });

  it("charges nothing for listing runs", async () => {
    await app.inject({ url: "/runs", headers: { "x-user-id": USER } });
    expect(calls).toEqual([]);
  });
});
