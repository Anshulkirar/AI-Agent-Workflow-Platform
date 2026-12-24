import { supportsTemperature } from "./models.js";
import type { LlmToolCall, ProviderAdapter } from "./types.js";

type Payload = {
  model: string;
  stop_reason: string | null;
  content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
  usage: Record<string, unknown>;
};

// Models whose safety classifiers can decline a request; the API then re-runs it on a fallback model.
const HAS_FALLBACK = /^claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/;

const count = (value: unknown) => (typeof value === "number" ? value : 0);

export const anthropic: ProviderAdapter = {
  url: "https://api.anthropic.com/v1/messages",
  headers: (apiKey, request) => ({
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
    ...(HAS_FALLBACK.test(request.model) ? { "anthropic-beta": "server-side-fallback-2026-07-01" } : {}),
  }),
  body: (request) => ({
    model: request.model,
    max_tokens: request.maxTokens,
    messages: request.messages.map((message) => {
      if (message.role === "assistant") return { role: "assistant", content: message.raw };
      if (message.role === "user") return message;
      return {
        role: "user",
        content: message.results.map((result) => ({
          type: "tool_result",
          tool_use_id: result.id,
          content: result.content,
          ...(result.isError ? { is_error: true } : {}),
        })),
      };
    }),
    ...(request.system ? { system: request.system } : {}),
    ...(request.temperature !== undefined && supportsTemperature("anthropic", request.model)
      ? { temperature: Math.min(request.temperature, 1) } // Anthropic's range is 0-1, agents allow 0-2.
      : {}),
    ...(request.tools?.length
      ? { tools: request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })) }
      : {}),
    ...(HAS_FALLBACK.test(request.model) ? { fallbacks: "default" } : {}),
  }),
  parse: (payload) => {
    const data = payload as Payload;
    return {
      provider: "anthropic",
      model: data.model,
      text: data.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join(""),
      toolCalls: data.content
        .filter((block) => block.type === "tool_use")
        .map((block): LlmToolCall => ({ id: block.id!, name: block.name!, input: block.input })),
      stopReason: data.stop_reason,
      raw: data.content,
      usage: {
        // input_tokens excludes cached tokens, so add them back.
        inputTokens:
          count(data.usage.input_tokens) + count(data.usage.cache_creation_input_tokens) + count(data.usage.cache_read_input_tokens),
        outputTokens: count(data.usage.output_tokens),
        providerUsage: data.usage,
      },
    };
  },
};
