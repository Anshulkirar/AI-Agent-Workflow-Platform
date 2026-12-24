import { supportsTemperature } from "./models.js";
import type { ProviderAdapter } from "./types.js";

type Payload = {
  model: string;
  choices: Array<{
    finish_reason: string | null;
    message: {
      content: string | null;
      refusal?: string | null;
      tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    };
  }>;
  usage: Record<string, unknown> & { prompt_tokens?: number; completion_tokens?: number };
};

function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export const openai: ProviderAdapter = {
  url: "https://api.openai.com/v1/chat/completions",
  headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
  body: (request) => ({
    model: request.model,
    max_completion_tokens: request.maxTokens,
    messages: [
      ...(request.system ? [{ role: "system", content: request.system }] : []),
      ...request.messages.flatMap((message): unknown[] => {
        if (message.role === "assistant") return [message.raw];
        if (message.role === "user") return [message];
        return message.results.map((result) => ({ role: "tool", tool_call_id: result.id, content: result.content }));
      }),
    ],
    ...(request.temperature !== undefined && supportsTemperature("openai", request.model)
      ? { temperature: request.temperature }
      : {}),
    ...(request.tools?.length
      ? {
          tools: request.tools.map((tool) => ({
            type: "function",
            function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
          })),
        }
      : {}),
  }),
  parse: (payload) => {
    const data = payload as Payload;
    const choice = data.choices[0]!;
    return {
      provider: "openai",
      model: data.model,
      text: choice.message.content ?? "",
      toolCalls: (choice.message.tool_calls ?? []).map((call) => ({
        id: call.id,
        name: call.function.name,
        input: parseArguments(call.function.arguments),
      })),
      stopReason: choice.message.refusal ? "refusal" : choice.finish_reason,
      raw: choice.message,
      usage: {
        inputTokens: data.usage.prompt_tokens ?? 0,
        outputTokens: data.usage.completion_tokens ?? 0,
        providerUsage: data.usage,
      },
    };
  },
};
