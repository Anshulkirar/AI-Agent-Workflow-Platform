import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

// One fake server plays both the auth service (key lookup) and the execution service.
const token = "test-internal-token-of-at-least-32-characters";
const key = (letter: string) => `af_live_${letter.repeat(43)}`;
const agentId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const run = {
  id: runId,
  userId: "creator",
  source: { type: "agent", id: agentId, name: "Researcher" },
  status: "queued",
  trigger: "api",
  input: "hi",
  output: null,
  logs: [{ message: "internal" }],
  promptTokens: 0,
  completionTokens: 0,
  durationMs: 0,
  queuedAt: "2026-12-25T00:00:00.000Z",
  startedAt: null,
  completedAt: null,
};

let upstream: FastifyInstance;
let url: string;
let verifications = 0;
let forwarded: { headers: Record<string, unknown>; body: unknown } | undefined;

function gateway(env: Record<string, string> = {}) {
  const config = loadConfig({
    INTERNAL_API_TOKEN: token,
    LOG_LEVEL: "silent",
    AUTH_SERVICE_URL: url,
    EXECUTION_SERVICE_URL: url,
    ...env,
  });
  return buildApp({ config, services: [] });
}

beforeAll(async () => {
  upstream = Fastify();
  upstream.post<{ Body: { key: string } }>("/internal/api-keys/verify", async (request, reply) => {
    verifications++;
    const scopes = { [key("a")]: ["agents:run", "runs:read"], [key("r")]: ["runs:read"] }[request.body.key];
    if (!scopes) return reply.code(401).send({ error: { code: "UNAUTHENTICATED", message: "no" } });
    return { keyId: request.body.key.slice(-4), userId: "creator", organizationId: "org", workspaceId: "ws", scopes };
  });
  upstream.post("/runs", async (request, reply) => {
    forwarded = { headers: request.headers, body: request.body };
    return reply.code(201).send(run);
  });
  upstream.get("/runs", async () => [run]);
  upstream.get("/runs/:id", async (_request, reply) =>
    reply.code(404).send({ error: { code: "NOT_FOUND", message: "Run not found." } }),
  );
  url = await upstream.listen({ port: 0, host: "127.0.0.1" });
});
afterAll(() => upstream.close());

const auth = (letter: string) => ({ authorization: `Bearer ${key(letter)}` });
const start = (app: FastifyInstance, headers: Record<string, string>, payload: object = { input: "hi" }) =>
  app.inject({ method: "POST", url: `/v1/public/agents/${agentId}/runs`, headers, payload });

describe("public API", () => {
  it("starts a run as the key's creator, ignoring identity headers from the client", async () => {
    const app = gateway();
    const response = await start(app, { ...auth("a"), "x-user-id": "someone-else", "x-workspace-id": "other", "idempotency-key": "k1" });
    expect(response.statusCode).toBe(201);
    expect(forwarded!.headers).toMatchObject({ "x-user-id": "creator", "x-organization-id": "org", "x-workspace-id": "ws", "idempotency-key": "k1" });
    expect(forwarded!.headers.authorization).toBeUndefined();
    expect(forwarded!.body).toEqual({ input: "hi", sourceType: "agent", sourceId: agentId, trigger: "api" });
    expect(response.json()).not.toHaveProperty("userId");
    expect(response.json()).not.toHaveProperty("logs");
    await app.close();
  });

  it("refuses missing, malformed and unknown keys", async () => {
    const app = gateway();
    const before = verifications;
    for (const headers of [{}, { authorization: "Bearer nope" }, { cookie: "af_session=abc" }]) {
      expect((await start(app, headers as Record<string, string>)).statusCode).toBe(401);
    }
    expect(verifications).toBe(before);
    expect((await start(app, auth("z"))).json().error.code).toBe("UNAUTHENTICATED");
    await app.close();
  });

  it("enforces scopes", async () => {
    const app = gateway();
    expect((await start(app, auth("r"))).statusCode).toBe(403);
    const list = await app.inject({ url: "/v1/public/runs", headers: auth("r") });
    expect(list.json().data).toHaveLength(1);
    await app.close();
  });

  it("validates requests and passes service errors through", async () => {
    const app = gateway();
    expect((await start(app, auth("a"), { input: "hi", sourceType: "workflow" })).json().error.code).toBe("VALIDATION_ERROR");
    const missing = await app.inject({ url: `/v1/public/runs/${runId}`, headers: auth("a") });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.message).toBe("Run not found.");
    await app.close();
  });

  it("limits each key on its own, and each IP before any key is checked", async () => {
    const app = gateway({ API_KEY_RATE_LIMIT_MAX: "2" });
    const list = (letter: string) => app.inject({ url: "/v1/public/runs", headers: auth(letter) });
    expect((await list("a")).headers["x-ratelimit-remaining"]).toBe("1");
    await list("a");
    const limited = await list("a");
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
    expect((await list("r")).statusCode).toBe(200);
    await app.close();

    const flooded = gateway({ RATE_LIMIT_MAX: "1" });
    await start(flooded, auth("z"));
    const before = verifications;
    expect((await start(flooded, auth("z"))).statusCode).toBe(429);
    expect(verifications).toBe(before);
    await flooded.close();
  });
});
