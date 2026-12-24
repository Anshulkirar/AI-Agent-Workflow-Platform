import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Fastify from "fastify";
import { createLogger, observabilityOptions, registerObservability, scrub, scrubText, traceHeaders, withContext } from "../src/index.js";

describe("redaction", () => {
  it("hides secret keys and secret-looking text, and keeps token counts", () => {
    const clean = scrub({ password: "p", apiKey: "k", nested: [{ internalToken: "t", inputTokens: 12 }] });
    assert.deepEqual(clean, { password: "[redacted]", apiKey: "[redacted]", nested: [{ internalToken: "[redacted]", inputTokens: 12 }] });
    for (const secret of ["Bearer abcdefghijklmnop", "postgres://u:hunter2@db/x", "redis://:hunter2@redis", "sk-ant-abcdefghijklmnopqrstu", "/reset?token=hunter2", "/invite/abcdefghijklmnopqrstuvwxyz"]) {
      assert.ok(!/hunter2|abcdefghijklmnop/.test(scrubText(secret)), secret);
    }
  });

  it("applies to log lines, including errors, and adds the context", () => {
    const lines: string[] = [];
    const log = createLogger("test", "info", { write: (line: string) => void lines.push(line) });
    withContext({ runId: "r1", traceId: "t1" }, () => log.error({ err: new Error("login to postgres://u:hunter2@db failed"), password: "hunter2" }, "Bearer hunter2hunter2"));
    assert.ok(!lines[0]!.includes("hunter2"), lines[0]);
    const entry = JSON.parse(lines[0]!);
    assert.deepEqual([entry.service, entry.level, entry.runId, entry.traceId], ["test", "error", "r1", "t1"]);
  });
});

describe("request tracing", () => {
  it("writes each id once on a request's log lines", () => {
    const lines: string[] = [];
    const log = createLogger("test", "info", { write: (line: string) => void lines.push(line) }).child({ reqId: "r", traceId: "t" });
    withContext({ requestId: "r", traceId: "t" }, () => log.info("done"));
    assert.equal(lines[0]!.split('"traceId"').length, 2);
    assert.equal(lines[0]!.split('"reqId"').length, 2);
  });

  const app = (edge: boolean) => {
    const server = Fastify(observabilityOptions("test", "silent", { edge }));
    registerObservability(server);
    server.post("/", async () => traceHeaders());
    server.get("/boom", async (_request, reply) => reply.code(503).send({ error: { code: "SERVICE_UNAVAILABLE", message: "x" } }));
    return server;
  };
  const headers = { "x-request-id": "req-1", traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01` };

  it("passes a service's ids on to its own calls", async () => {
    const sent = (await app(false).inject({ method: "POST", url: "/", headers, payload: { a: 1 } })).json();
    assert.equal(sent["x-request-id"], "req-1");
    assert.ok(sent.traceparent.startsWith(`00-${"a".repeat(32)}-`));
  });

  it("ignores ids from the public at the edge, and puts the request id on server errors", async () => {
    const sent = (await app(true).inject({ method: "POST", url: "/", headers, payload: {} })).json();
    assert.notEqual(sent["x-request-id"], "req-1");
    assert.ok(!sent.traceparent.includes("a".repeat(32)));
    const failed = (await app(false).inject({ method: "GET", url: "/boom", headers })).json();
    assert.equal(failed.error.requestId, "req-1");
  });
});
