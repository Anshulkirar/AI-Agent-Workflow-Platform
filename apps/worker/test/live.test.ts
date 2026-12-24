// Calls the real provider APIs. Skipped unless LLM_LIVE_TESTS=1; see the "test:live" script.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLlmClient } from "../src/llm/client.js";
import { LlmError, type ProviderName } from "../src/llm/types.js";

const enabled = process.env.LLM_LIVE_TESTS === "1";
const cases: Array<{ provider: ProviderName; model: string; key: string | undefined }> = [
  { provider: "anthropic", model: "claude-haiku-5-5", key: process.env.ANTHROPIC_API_KEY },
  { provider: "openai", model: "gpt-4o-mini", key: process.env.OPENAI_API_KEY },
];

for (const { provider, model, key } of cases) {
  const request = {
    provider,
    model,
    system: "Answer with one word.",
    messages: [{ role: "user" as const, content: "Say hello." }],
    maxTokens: 500,
  };
  const client = (apiKey: string) =>
    createLlmClient({ mode: "live", anthropicApiKey: apiKey, openaiApiKey: apiKey });

  test(`${provider}: real call`, { skip: !enabled ? "live tests off" : !key && "no API key set" }, async () => {
    const response = await client(key!).complete(request);
    assert.ok(response.text.length > 0);
    assert.ok(response.usage.inputTokens > 0 && response.usage.outputTokens > 0);
    console.log(`${provider} ${response.model}: ${response.usage.inputTokens} in, ${response.usage.outputTokens} out`);
  });

  test(`${provider}: real rejection of an invalid key`, { skip: !enabled && "live tests off" }, async () => {
    await assert.rejects(
      client("sk-invalid-key-for-testing").complete(request),
      (error) => {
        assert.ok(error instanceof LlmError);
        console.log(`${provider}: ${error.code} ${error.message}`);
        return error.code === "LLM_AUTH_FAILED";
      },
    );
  });
}
