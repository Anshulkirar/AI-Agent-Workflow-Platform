import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { runAgent, type AgentRunDeps } from "../src/agent-run.js";
import { createLlmBilling } from "../src/llm-billing.js";
import { createLlmClient } from "../src/llm/client.js";
import { CreditsExhaustedError } from "../src/metering.js";

const scope = { organizationId: "org", workspaceId: "ws" };
const call = { provider: "openai", model: "gpt-4o", inputTokens: 100, outputTokens: 20 };

/** The llm_usage table, as much of it as the billing code touches. */
function usageTable() {
  const rows = new Map<string, Record<string, any>>();
  return {
    rows,
    query: async (sql: string, v: any[]) => {
      const key = `${v[0]}/${v[1]}`;
      const pending = [...rows.values()].filter((row) => !row.billed);
      if (sql.startsWith("INSERT")) {
        if (!rows.has(key)) rows.set(key, { run_id: v[0], step_id: v[1], organization_id: v[2], input_tokens: v[6] });
      } else if (sql.includes("SET billed_at")) rows.get(key)!.billed = true;
      else if (sql.startsWith("SELECT")) return { rows: v.length ? pending.filter((row) => `${row.run_id}/${row.step_id}` === key) : pending };
      return { rows: [] };
    },
  };
}

function stubAuth(status: () => number, body: object = { credits: 1, shortfall: 0 }) {
  const sent: any[] = [];
  mock.method(globalThis, "fetch", async (_url: string, init: { body?: string }) => {
    if (init.body) sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify(body), { status: status() });
  });
  return sent;
}
afterEach(() => mock.restoreAll());

describe("LLM billing", () => {
  it("keeps a call that could not be billed and sends it once the service is back", async () => {
    mock.method(console, "error", () => {});
    const db = usageTable();
    let status = 503;
    const sent = stubAuth(() => status);
    const billing = createLlmBilling(db, "http://auth", "test-internal-token-of-at-least-32-characters");

    assert.equal(await billing.record(scope, "r1", "llm-1", call), null);
    status = 200;
    await billing.flush();
    await billing.flush();
    // A retried run repeating the step sends nothing more.
    await billing.record(scope, "r1", "llm-1", { ...call, inputTokens: 999 });

    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0]);
    assert.equal(sent[1].stepId, "llm-1");
  });

  it("refuses a call when no credits are left", async () => {
    stubAuth(() => 200, { balance_credits: 0 });
    const billing = createLlmBilling(usageTable(), "http://auth", "test-internal-token-of-at-least-32-characters");
    await assert.rejects(billing.assertCredits("org"), CreditsExhaustedError);
  });

  it("bills every model call of an agent run as its own step", async () => {
    const billed: string[] = [];
    let turns = 0;
    const reply = (toolCalls: boolean) => ({
      model: "gpt-4o",
      choices: [{ finish_reason: toolCalls ? "tool_calls" : "stop", message: toolCalls ? { content: null, tool_calls: [{ id: "c", function: { name: "nope", arguments: "{}" } }] } : { content: "done" } }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    });
    const deps: AgentRunDeps = {
      llm: createLlmClient({ mode: "live", openaiApiKey: "k", fetch: (async () => new Response(JSON.stringify(reply(++turns === 1)))) as typeof fetch }),
      db: { query: async () => ({ rows: [{ status: "running" }] }) },
      tools: { list: async () => [], execute: async () => ({ ok: true, result: null }) },
      addLog: async () => {},
      saveToolStep: async () => {},
      billing: {
        assertCredits: async () => {},
        record: async (_runId, stepId, usage) => (billed.push(`${stepId}:${usage.inputTokens}+${usage.outputTokens}`), null),
      },
      limits: { maxToolIterations: 8, maxTotalTokens: 100_000 },
    };
    const agent = { id: "a", version: 1, instructions: "", tools: [], settings: { model: "gpt-4o" } };
    await runAgent(deps, { runId: "r1", tenant: { userId: "u", ...scope } }, agent, "hi", 5000);
    assert.deepEqual(billed, ["llm-1:100+20", "llm-2:100+20"]);
  });
});
