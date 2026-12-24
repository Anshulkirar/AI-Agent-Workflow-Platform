import Fastify from "fastify";
import { registerSecurityHeaders } from "@agentflow/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

// A real service behind the gateway, so the headers are checked after proxying.
const upstream = Fastify();
registerSecurityHeaders(upstream, { production: true });
upstream.get("/auth/me", async () => ({ ok: true }));
let url: string;

const gateway = (NODE_ENV: "production" | "development") =>
  buildApp({
    config: loadConfig({
      NODE_ENV,
      INTERNAL_API_TOKEN: "test-internal-token-of-at-least-32-characters",
      LOG_LEVEL: "silent",
    }),
    services: [{ name: "auth", prefix: "/v1/auth", upstream: url, rewritePrefix: "/auth", access: "public" }],
  });

const expected = {
  "content-security-policy": "default-src 'none';base-uri 'none';form-action 'none';frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

beforeAll(async () => {
  url = await upstream.listen({ port: 0, host: "127.0.0.1" });
});
afterAll(() => upstream.close());

describe("security headers", () => {
  it.each([
    ["a normal response", { url: "/health" }, 200],
    ["a proxied response", { url: "/v1/auth/me" }, 200],
    ["an unknown route", { url: "/nope" }, 404],
    ["a rejected origin", { method: "POST" as const, url: "/v1/auth/login", headers: { origin: "https://evil.example" } }, 403],
  ])("are on %s", async (_name, request, status) => {
    const app = gateway("production");
    const response = await app.inject(request);
    expect(response.statusCode).toBe(status);
    expect(response.headers).toMatchObject({
      ...expected,
      "strict-transport-security": "max-age=31536000",
    });
    await app.close();
  });

  it("sends HSTS only in production", async () => {
    const app = gateway("development");
    const response = await app.inject("/health");
    expect(response.headers).toMatchObject(expected);
    expect(response.headers["strict-transport-security"]).toBeUndefined();
    await app.close();
  });
});
