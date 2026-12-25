import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, type AgentDefinition, type AgentRunDeps, type ToolStep } from "../src/agent-run.js";
import { createLlmClient } from "../src/llm/client.js";
import { LlmError } from "../src/llm/types.js";
import type { ToolOutcome } from "../src/tools-client.js";

const TOOL_ID = "11111111-1111-4111-8111-111111111111";
const context = { runId: "run-1", tenant: { userId: "u", organizationId: "o", workspaceId: "w" } };
const agent = (model: string): AgentDefinition => ({
  id: "agent-1",
  version: 1,
  instructions: "Use the tool.",
  tools: [TOOL_ID, "web-search"],
  settings: { model, maxTokens: 500 },
});

const anthropicTurn = (name: string) => ({
  model: "claude-haiku-5-5",
  stop_reason: "tool_use",
  content: [
    { type: "thinking", thinking: "", signature: "sig" },
    { type: "tool_use", id: "t1", name, input: {} },
  ],
  usage: { input_tokens: 100, output_tokens: 20 },
});
const anthropicAnswer = {
  model: "claude-haiku-5-5",
  stop_reason: "end_turn",
  content: [{ type: "text", text: "The page is about examples." }],
  usage: { input_tokens: 150, output_tokens: 30 },
};

function setup(replies: unknown[], outcome: ToolOutcome, limits = { maxToolIterations: 8, maxTotalTokens: 100_000 }) {
  const sent: Array<Record<string, any>> = [];
  const executed: unknown[][] = [];
  const steps: ToolStep[] = [];
  const logs: string[] = [];
  let usage: any;
  const deps: AgentRunDeps = {
    llm: createLlmClient({
      mode: "live",
      anthropicApiKey: "k",
      openaiApiKey: "k",
      fetch: (async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(init.body as string));
        return new Response(JSON.stringify(replies[Math.min(sent.length, replies.length) - 1]), { status: 200 });
      }) as typeof fetch,
    }),
    db: {
      query: async (sql, values) => {
        if (sql.startsWith("UPDATE execution_runs")) usage = JSON.parse(values[3] as string);
        return { rows: [{ status: "running" }] };
      },
    },
    tools: {
      list: async (_context, _agentId, ids) => {
        assert.deepEqual(ids, [TOOL_ID]);
        return [{ id: TOOL_ID, name: "Fetch page!", description: "Fetches.", inputSchema: { type: "object", properties: {} } }];
      },
      execute: async (run, agentId, toolId, input) => {
        executed.push([run.runId, run.tenant.workspaceId, agentId, toolId, input]);
        return outcome;
      },
    },
    addLog: async (_id, _level, message) => void logs.push(message),
    saveToolStep: async (_id, step) => void steps.push(step),
    limits,
  };
  return { deps, sent, executed, steps, logs, usage: () => usage };
}

const fails = async (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (error) => error instanceof LlmError && error.code === code && !error.retryable);

test("Anthropic: the tool result goes back to the model, which answers", async () => {
  const run = setup([anthropicTurn("Fetch_page"), anthropicAnswer], { ok: true, result: { status: 200, body: "Example Domain" } });
  const output = await runAgent(run.deps, context, agent("claude-haiku-5-5"), "What is on the page?", 5000);

  assert.equal(output, "The page is about examples.");
  assert.equal(run.sent[0]!.tools[0].name, "Fetch_page");
  assert.deepEqual(run.executed, [["run-1", "w", "agent-1", TOOL_ID, {}]]);
  const [, assistant, results] = run.sent[1]!.messages;
  assert.deepEqual(assistant.content, anthropicTurn("Fetch_page").content);
  assert.equal(results.content[0].tool_use_id, "t1");
  assert.match(results.content[0].content, /Example Domain/);
  assert.deepEqual(run.steps.map((step) => step.status), ["running", "completed"]);
  assert.equal(run.usage().inputTokens, 250);
  assert.equal(run.usage().outputTokens, 50);
  assert.ok(run.logs.some((line) => line.includes("web-search")));
});

test("OpenAI: tool calls are answered with tool messages", async () => {
  const message = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Fetch_page", arguments: "{}" } }] };
  const reply = (finish_reason: string, body: unknown) => ({
    model: "gpt-4o-mini",
    choices: [{ finish_reason, message: body }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
  const run = setup([reply("tool_calls", message), reply("stop", { role: "assistant", content: "Done." })], { ok: true, result: "page" });
  assert.equal(await runAgent(run.deps, context, agent("gpt-4o-mini"), "hi", 5000), "Done.");
  assert.deepEqual(run.sent[1]!.messages.slice(2), [message, { role: "tool", tool_call_id: "c1", content: "page" }]);
});

test("a failed tool is reported to the model and recorded", async () => {
  const run = setup([anthropicTurn("Fetch_page"), anthropicAnswer], { ok: false, error: "HTTP request failed with status 503." });
  await runAgent(run.deps, context, agent("claude-haiku-5-5"), "hi", 5000);
  assert.equal(run.sent[1]!.messages[2].content[0].is_error, true);
  assert.equal(run.steps.at(-1)!.status, "failed");
});

test("a tool the agent does not have is never executed", async () => {
  const run = setup([anthropicTurn("drop_tables"), anthropicAnswer], { ok: true, result: 1 });
  await runAgent(run.deps, context, agent("claude-haiku-5-5"), "hi", 5000);
  assert.equal(run.executed.length, 0);
  assert.equal(run.sent[1]!.messages[2].content[0].is_error, true);
});

test("tool rounds stop at the limit", async () => {
  const run = setup([anthropicTurn("Fetch_page")], { ok: true, result: "again" });
  await fails(runAgent(run.deps, context, agent("claude-haiku-5-5"), "hi", 5000), "TOOL_ITERATION_LIMIT");
  assert.equal(run.executed.length, 8);
  assert.equal(run.sent.length, 9);
});

test("the run's token limit stops the loop and caps each request", async () => {
  const run = setup([anthropicTurn("Fetch_page")], { ok: true, result: "again" }, { maxToolIterations: 8, maxTotalTokens: 300 });
  await fails(runAgent(run.deps, context, agent("claude-haiku-5-5"), "hi", 5000), "TOKEN_LIMIT_EXCEEDED");
  assert.equal(run.sent.length, 3);
  assert.equal(run.sent[1]!.max_tokens, 180);
});

test("with tools turned off, none are offered or looked up", async () => {
  const run = setup([anthropicAnswer], { ok: true, result: "unused" });
  run.deps.tools.list = async () => assert.fail("tools must not be listed");
  await runAgent(run.deps, context, { ...agent("claude-haiku-5-5"), toolsDisabled: true }, "hi", 5000);
  assert.equal(run.sent[0]!.tools?.length ?? 0, 0);
  assert.equal(run.executed.length, 0);
});
