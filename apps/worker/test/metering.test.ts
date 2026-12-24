import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { createMeter, CreditsExhaustedError } from "../src/metering.js";

const scope = { organizationId: "org", workspaceId: "ws" };
const meter = createMeter("http://auth", "test-internal-token-of-at-least-32-characters");

function stubLedger(status = 200) {
  const sent: unknown[] = [];
  mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return new Response("{}", { status });
  });
  return sent;
}
afterEach(() => mock.restoreAll());

describe("run metering", () => {
  it("keys a run's charge by its id, so another attempt repeats the same key", async () => {
    const sent = stubLedger();
    await meter.chargeRun(scope, "r1", "workflow");
    await meter.chargeRun(scope, "r1", "workflow");
    const charge = { ...scope, idempotencyKey: "run:r1", category: "workflow_execution", credits: 1 };
    assert.deepEqual(sent, [charge, charge]);
  });

  it("tells running out of credits apart from an unavailable meter", async () => {
    stubLedger(402);
    await assert.rejects(meter.chargeRun(scope, "r1", "agent"), CreditsExhaustedError);
    stubLedger(503);
    await assert.rejects(meter.chargeRun(scope, "r1", "agent"), (error) => !(error instanceof CreditsExhaustedError));
  });
});
