export type ProviderName = "anthropic" | "openai";

export type LlmToolResult = { id: string; content: string; isError: boolean };

export type LlmMessage =
  | { role: "user"; content: string }
  /** A model turn, passed back exactly as the provider sent it (`LlmResponse.raw`). */
  | { role: "assistant"; raw: unknown }
  | { role: "tool"; results: LlmToolResult[] };

export type LlmTool = { name: string; description: string; inputSchema: Record<string, unknown> };

export type LlmToolCall = { id: string; name: string; input: unknown };

export type LlmRequest = {
  provider: ProviderName;
  model: string;
  system: string;
  messages: LlmMessage[];
  tools?: LlmTool[];
  /** Left out of the request for models that reject it (see supportsTemperature). */
  temperature?: number;
  maxTokens: number;
};

export type LlmResponse = {
  provider: ProviderName;
  /** The model that answered, as reported by the provider. */
  model: string;
  text: string;
  toolCalls: LlmToolCall[];
  stopReason: string | null;
  /** The provider's assistant turn, to append when the conversation continues. */
  raw: unknown;
  usage: {
    inputTokens: number;
    outputTokens: number;
    /** The provider's own usage object, stored unchanged. */
    providerUsage: Record<string, unknown>;
  };
};

/** `message` is safe to store and show to users: it never contains an API key. */
export class LlmError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** Whether running the whole job again could succeed. */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export type ProviderAdapter = {
  url: string;
  headers: (apiKey: string, request: LlmRequest) => Record<string, string>;
  body: (request: LlmRequest) => Record<string, unknown>;
  parse: (payload: unknown, request: LlmRequest) => LlmResponse;
};
