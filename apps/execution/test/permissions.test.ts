import type { Pool } from "@agentflow/db";
import type { OrgRole } from "@agentflow/types";
import type { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const USER = "11111111-1111-4111-8111-111111111111";
const COLLEAGUE = "33333333-3333-4333-8333-333333333333";
const RUN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

let role: OrgRole = "viewer";
let startedBy = USER;
const run = () => ({ id: RUN, user_id: startedBy, status: "running", queued_at: new Date(), created_at: new Date(), updated_at: new Date() });
const query = async (sql: string) =>
  sql.includes("execution_logs") ? { rows: [] } : { rows: [run()], rowCount: 1 };
// Cancelling runs in a transaction, which takes its own connection.
const db = { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool;

const app = buildApp({
  config: loadConfig({
    INTERNAL_API_TOKEN: "test-internal-token-of-at-least-32-characters",
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    EXECUTION_DATABASE_URL: "postgres://unused@127.0.0.1/unused",
    REDIS_URL: "redis://127.0.0.1:1",
  }),
  db,
  redis: {} as Redis,
  resolveMembership: async () => ({ organizationId: USER, workspaceId: USER, role }),
});
afterAll(() => app.close());

const cancel = async () =>
  (await app.inject({ method: "POST", url: `/runs/${RUN}/cancel`, headers: { "x-user-id": USER } })).statusCode;

describe("run permissions", () => {
  it.each<[OrgRole, number, number]>([
    // role, cancel own run, cancel a colleague's run
    ["viewer", 403, 403],
    ["member", 200, 403],
    ["developer", 200, 200],
    ["admin", 200, 200],
  ])("%s", async (current, own, others) => {
    role = current;
    startedBy = USER;
    expect(await cancel()).toBe(own);
    startedBy = COLLEAGUE;
    expect(await cancel()).toBe(others);
  });
});
