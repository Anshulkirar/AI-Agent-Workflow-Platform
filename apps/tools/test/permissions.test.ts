import type { Pool } from "@agentflow/db";
import type { OrgRole } from "@agentflow/types";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const USER = "11111111-1111-4111-8111-111111111111";
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WORKSPACE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOOL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

// A disabled tool, so reaching execution answers 409 without calling anything.
const row = {
  id: TOOL,
  user_id: USER,
  definition_key: "http",
  name: "CRM",
  enabled: false,
  config: { url: "https://example.com", headers: { "x-api-key": "secret" } },
  created_at: new Date(),
  updated_at: new Date(),
  last_tested_at: null,
};
const db = { query: async () => ({ rows: [row], rowCount: 1 }) } as unknown as Pool;

let role: OrgRole | null = "viewer";
const app = buildApp({
  config: loadConfig({
    INTERNAL_API_TOKEN: "test-internal-token-of-at-least-32-characters",
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    TOOLS_DATABASE_URL: "postgres://unused@127.0.0.1/unused",
    TOOL_CREDENTIALS_KEY: "test-only-key-of-at-least-32-characters",
  }),
  db,
  resolveMembership: async () => role && { organizationId: ORG, workspaceId: WORKSPACE, role },
});
afterAll(() => app.close());

const call = (method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
  app.inject({ method, url, headers: { "x-user-id": USER }, ...(payload && { payload }) });
const step = () =>
  app.inject({
    method: "POST",
    url: `/internal/tools/${TOOL}/execute`,
    headers: { "x-internal-token": "test-internal-token-of-at-least-32-characters" },
    payload: { userId: USER, organizationId: ORG, workspaceId: WORKSPACE, input: {} },
  });

describe("tool permissions", () => {
  it.each<[OrgRole, number, number, number]>([
    // role, direct execute, delete, workflow step
    ["viewer", 403, 403, 403],
    ["member", 403, 403, 409],
    ["developer", 409, 403, 409],
    ["admin", 409, 204, 409],
    ["owner", 409, 204, 409],
  ])("%s", async (current, execute, remove, workflowStep) => {
    role = current;
    expect((await call("POST", `/tools/${TOOL}/execute`, {})).statusCode).toBe(execute);
    expect((await call("DELETE", `/tools/${TOOL}`)).statusCode).toBe(remove);
    expect((await step()).statusCode).toBe(workflowStep);
  });

  it("refuses a workflow step once the user is no longer a member", async () => {
    role = null;
    expect((await step()).statusCode).toBe(403);
  });

  it("shows configured headers only to roles that manage tools", async () => {
    for (const current of ["viewer", "member", "developer"] as const) {
      role = current;
      expect((await call("GET", `/tools/${TOOL}`)).body).not.toContain("secret");
      expect((await call("GET", "/tools")).body).not.toContain("secret");
    }
    role = "admin";
    expect((await call("GET", `/tools/${TOOL}`)).body).toContain("secret");
  });
});
