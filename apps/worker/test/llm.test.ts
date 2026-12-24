import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, type AgentDefinition } from "../src/agent-run.js";
import { createLlmClient, type LlmClientOptions } from "../src/llm/client.js";
import { providerForModel, supportsTemperature } from "../src/llm/models.js";
import { LlmError, type LlmRequest, type ProviderName } from "../src/llm/types.js";

const KEY = "sk-test-secret-1234567890";

const request = (provider: ProviderName, model: string): LlmRequest => ({
  provider,
  model,
  system: "Be brief.",
  messages: [{ role: "user", content: "Hello" }],
  tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
  temperature: 0.4,
  maxTokens: 100,
});

const anthropicOk = {
  model: "claude-haiku-4-5",
  stop_reason: "end_turn",
  content: [
    { type: "thinking", thinking: "" },
    { type: "text", text: "Hi" },
    { type: "tool_use", id: "t1", name: "search", input: { q: 1 } },
  ],
  usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 2 },
};

const openaiOk = {
  model: "gpt-4o-mini",
  choices: [
    {
      finish_reason: "stop",
      message: { content: "Hi", tool_calls: [{ id: "c1", function: { name: "search", arguments: '{"q":1}' } }] },
    },
  ],
  usage: { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20 },
};

/** A client whose "network" plays back the given replies in order and records what was sent. */
function fakeClient(replies: Array<{ status: number; body: unknown; headers?: Record<string, string> } | Error>, extra: Partial<LlmClientOptions> = {}) {
  const sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, any> }> = [];
  const waits: number[] = [];
  const client = createLlmClient({
    mode: "live",
    anthropicApiKey: KEY,
    openaiApiKey: KEY,
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
      const reply = replies[Math.min(sent.length - 1, replies.length - 1)]!;
      if (reply instanceof Error) throw reply;
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: reply.headers ?? {} });
    }) as typeof fetch,
    sleep: async (ms) => void waits.push(ms),
    ...extra,
  });
  return { client, sent, waits };
}

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof LlmError);
    return error;
  }
  return assert.fail("expected the call to fail");
};

test("Anthropic request and response are translated", async () => {
  const { client, sent } = fakeClient([{ status: 200, body: anthropicOk }]);
  const response = await client.complete(request("anthropic", "claude-haiku-4-5"));
  assert.equal(sent[0]!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(sent[0]!.headers["x-api-key"], KEY);
  assert.equal(sent[0]!.body.system, "Be brief.");
  assert.equal(sent[0]!.body.temperature, 0.4);
  assert.equal(sent[0]!.body.tools[0].input_schema.type, "object");
  assert.equal(sent[0]!.body.fallbacks, undefined);
  assert.equal(response.text, "Hi");
  assert.deepEqual(response.toolCalls, [{ id: "t1", name: "search", input: { q: 1 } }]);
  assert.equal(response.usage.inputTokens, 13);
  assert.equal(response.usage.outputTokens, 7);
});

test("newer Claude models get no temperature, and a refusal fallback where one exists", async () => {
  const { client, sent } = fakeClient([{ status: 200, body: anthropicOk }]);
  await client.complete(request("anthropic", "claude-sonnet-5-5"));
  assert.equal("temperature" in sent[0]!.body, false);
  assert.equal(sent[0]!.body.fallbacks, "default");
  assert.equal(sent[0]!.headers["anthropic-beta"], "server-side-fallback-2026-07-01");
  assert.equal(supportsTemperature("anthropic", "claude-opus-4-6"), true);
  assert.equal(supportsTemperature("anthropic", "claude-opus-4-7"), false);
  assert.equal(supportsTemperature("anthropic", "claude-haiku-5-5"), false);
});

test("OpenAI request and response are translated", async () => {
  const { client, sent } = fakeClient([{ status: 200, body: openaiOk }]);
  const response = await client.complete(request("openai", "gpt-4o-mini"));
  assert.equal(sent[0]!.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(sent[0]!.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(sent[0]!.body.messages[0], { role: "system", content: "Be brief." });
  assert.equal(sent[0]!.body.temperature, 0.4);
  assert.equal(sent[0]!.body.tools[0].function.name, "search");
  assert.deepEqual(response.toolCalls, [{ id: "c1", name: "search", input: { q: 1 } }]);
  assert.equal(response.usage.inputTokens, 13);
  assert.equal(response.usage.outputTokens, 7);
});

test("429, 5xx and network errors are retried with exponential backoff", async () => {
  const { client, sent, waits } = fakeClient([
    { status: 429, body: {} },
    { status: 529, body: {} },
    new Error("socket hang up"),
    { status: 200, body: openaiOk },
  ]);
  const retries: string[] = [];
  const response = await client.complete(request("openai", "gpt-4o-mini"), { onRetry: (m) => void retries.push(m) });
  assert.equal(response.text, "Hi");
  assert.equal(sent.length, 4);
  assert.equal(retries.length, 3);
  assert.ok(waits[0]! >= 1000 && waits[1]! >= 2000 && waits[2]! >= 4000);
});

test("retries stop after the limit, and retry-after is honoured", async () => {
  const { client, sent, waits } = fakeClient([{ status: 429, body: {}, headers: { "retry-after": "9" } }]);
  const error = await failure(client.complete(request("anthropic", "claude-haiku-4-5")));
  assert.equal(error.code, "LLM_RATE_LIMITED");
  assert.equal(error.retryable, true);
  assert.equal(sent.length, 4);
  assert.equal(waits[0], 9000);
});

test("a 4xx fails at once with the provider's reason and no key", async () => {
  const { client, sent } = fakeClient([{ status: 400, body: { error: { message: `bad field, key ${KEY} sk-proj-abc***xyz` } } }]);
  const error = await failure(client.complete(request("openai", "gpt-4o-mini")));
  assert.equal(error.code, "LLM_REQUEST_REJECTED");
  assert.equal(error.retryable, false);
  assert.match(error.message, /bad field/);
  assert.doesNotMatch(error.message, /sk-/);
  assert.equal(sent.length, 1);
});

test("an invalid key gives a clear error that quotes nothing from the provider", async () => {
  for (const provider of ["anthropic", "openai"] as const) {
    const { client, sent } = fakeClient([{ status: 401, body: { error: { message: `Incorrect API key: ${KEY}` } } }]);
    const error = await failure(client.complete(request(provider, "m")));
    assert.equal(error.code, "LLM_AUTH_FAILED");
    assert.match(error.message, new RegExp(`${provider.toUpperCase()}_API_KEY`));
    assert.doesNotMatch(error.message, /sk-/);
    assert.equal(sent.length, 1);
  }
});

test("a missing key and an unsupported model fail clearly", async () => {
  const client = createLlmClient({ mode: "live" });
  const error = await failure(client.complete(request("anthropic", "claude-haiku-4-5")));
  assert.equal(error.code, "LLM_NOT_CONFIGURED");
  assert.throws(() => providerForModel("gemini-2.5-pro"), /not supported/);
});

test("the run's timeout ends a waiting retry", async () => {
  const signal = AbortSignal.timeout(20);
  const { client } = fakeClient([{ status: 500, body: {} }], {
    sleep: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      signal.throwIfAborted();
    },
  });
  const error = await failure(client.complete(request("openai", "gpt-4o-mini"), { signal }));
  assert.equal(error.code, "LLM_TIMEOUT");
});

function fakeRun() {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const logs: string[] = [];
  return {
    queries,
    logs,
    db: { query: async (sql: string, values: unknown[]) => void queries.push({ sql, values }) },
    addLog: async (_runId: string, _level: string, message: string) => void logs.push(message),
    tools: { list: async () => [], execute: async () => assert.fail("no tool was offered") },
    saveToolStep: async () => {},
    limits: { maxToolIterations: 8, maxTotalTokens: 100_000 },
  };
}

const context = (runId: string) => ({ runId, tenant: { userId: "u", organizationId: "o", workspaceId: "w" } });

const agent: AgentDefinition = { id: "agent-1", tools: [], version: 3, instructions: "Be brief.", settings: { model: "gpt-4o-mini", temperature: 0.1, maxTokens: 50 } };

test("mock mode needs no keys or network, and token usage is saved", async () => {
  const { queries, ...deps } = fakeRun();
  const llm = createLlmClient({ mode: "mock", fetch: () => assert.fail("mock mode used the network") });
  const output = await runAgent({ ...deps, llm }, context("run-1"), agent, { q: "x" }, 1000);
  assert.match(output, /^Mock response to: /);

  const [run, log] = queries;
  const usage = JSON.parse(run!.values[3] as string);
  assert.deepEqual(run!.values.slice(0, 3), ["run-1", usage.inputTokens, usage.outputTokens]);
  assert.ok(usage.inputTokens > 0 && usage.outputTokens > 0);
  assert.equal(usage.agentVersion, 3);
  assert.equal(usage.model, "gpt-4o-mini");
  assert.equal(JSON.parse(log!.values[2] as string).inputTokens, usage.inputTokens);
});

test("usage is saved even when the answer is unusable", async () => {
  const { queries, ...deps } = fakeRun();
  const { client } = fakeClient([
    { status: 200, body: { ...openaiOk, choices: [{ finish_reason: "length", message: { content: "" } }] } },
  ]);
  const error = await failure(runAgent({ ...deps, llm: client }, context("run-2"), agent, "hi", 1000));
  assert.equal(error.code, "LLM_EMPTY_RESPONSE");
  assert.deepEqual(queries[0]!.values.slice(1, 3), [13, 7]);
});
