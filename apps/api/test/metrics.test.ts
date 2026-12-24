import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const INTERNAL = "test-internal-token-of-at-least-32-characters";
const TOKEN = "test-metrics-token-of-at-least-32-characters";

const gateway = (env: Record<string, string> = {}) =>
  buildApp({
    config: loadConfig({ INTERNAL_API_TOKEN: INTERNAL, LOG_LEVEL: "silent", ...env }),
    services: [],
  });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("metrics access control", () => {
  const app = gateway({ METRICS_TOKEN: TOKEN });
  let publicUrl: string;
  let metricsUrl: string;

  beforeAll(async () => {
    publicUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    metricsUrl = await app.metricsServer.listen({ port: 0, host: "127.0.0.1" });
  });
  afterAll(() => app.close());

  it("is not on the public gateway, even with the token", async () => {
    for (const path of ["/metrics", "/metrics/", "/%6Detrics", "/v1/metrics"]) {
      const response = await fetch(`${publicUrl}${path}`, { headers: bearer(TOKEN) });
      expect(response.status, path).toBe(404);
    }
  });

  it("lets a monitoring system with the token scrape the metrics port", async () => {
    await fetch(`${publicUrl}/health`);
    const response = await fetch(`${metricsUrl}/metrics`, { headers: bearer(TOKEN) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { service: string; requests: number };
    expect(body.service).toBe("api");
    expect(body.requests).toBeGreaterThan(0);
  });

  it.each([
    ["no credentials", {}],
    ["a wrong token", bearer("x".repeat(TOKEN.length))],
    ["the token without Bearer", { authorization: TOKEN }],
    ["the internal API token", bearer(INTERNAL)],
  ])("refuses %s", async (_name, headers) => {
    const response = await fetch(`${metricsUrl}/metrics`, { headers });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("uptimeSeconds");
  });

  it("answers nobody when no token is configured", async () => {
    const unconfigured = gateway({ METRICS_TOKEN: "" });
    const response = await unconfigured.metricsServer.inject({ url: "/metrics", headers: bearer("") });
    expect(response.statusCode).toBe(401);
    await unconfigured.close();
  });

  it("rejects a short token at startup", () => {
    expect(() => gateway({ METRICS_TOKEN: "short" })).toThrow("METRICS_TOKEN");
  });
});
