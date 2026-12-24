import type { Pool } from "@agentflow/db";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

// No route here reaches Redis, so no server is needed.
vi.mock("ioredis", () => ({ Redis: class { async quit() {} } }));

const TOKEN = "test-internal-token-of-at-least-32-characters";
const ID = "11111111-1111-4111-8111-111111111111";

// Rejected and invalid requests never reach the database, so none is needed.
const app = buildApp({
  config: loadConfig({ NODE_ENV: "test", LOG_LEVEL: "silent", INTERNAL_API_TOKEN: TOKEN, KNOWLEDGE_DATABASE_URL: "postgres://unused@127.0.0.1/unused", REDIS_URL: "redis://unused", EMBEDDING_PROVIDER: "mock" }),
  db: { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool,
});
afterAll(() => app.close());

const routes: Array<["GET" | "POST", string]> = [
  ["POST", `/internal/agents/${ID}/retrieve`],
];

describe.each(routes)("knowledge %s %s", (method, url) => {
  const call = (token?: string) =>
    app.inject({ method, url, headers: token === undefined ? {} : { "x-internal-token": token }, ...(method === "POST" && { payload: {} }) });

  it.each([
    ["no token", undefined],
    ["an empty token", ""],
    ["a wrong token", "x".repeat(TOKEN.length)],
    ["a prefix of the token", TOKEN.slice(0, -1)],
  ])("refuses %s", async (_label, token) => {
    const response = await call(token);
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("INTERNAL_AUTH_FAILED");
  });

  it("lets the right token through", async () => {
    const response = await call(TOKEN);
    expect(response.statusCode).not.toBe(401);
    expect(response.body).not.toContain("INTERNAL_AUTH_FAILED");
  });
});
