import { setTimeout as delay } from "node:timers/promises";
import { anthropic } from "./anthropic.js";
import { openai } from "./openai.js";
import { LlmError, type LlmRequest, type LlmResponse, type ProviderAdapter, type ProviderName } from "./types.js";

export type LlmClientOptions = {
  /** "mock" answers locally: no network, no keys. For automated tests. */
  mode: "live" | "mock";
  anthropicApiKey?: string | undefined;
  openaiApiKey?: string | undefined;
  maxRetries?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export type CallOptions = {
  signal?: AbortSignal;
  /** Told about each retry, so it can be written to the run's log. */
  onRetry?: (message: string) => Promise<void> | void;
};

export type LlmClient = { complete: (request: LlmRequest, options?: CallOptions) => Promise<LlmResponse> };

const providers: Record<ProviderName, ProviderAdapter & { label: string; keyName: string }> = {
  anthropic: { ...anthropic, label: "Anthropic", keyName: "ANTHROPIC_API_KEY" },
  openai: { ...openai, label: "OpenAI", keyName: "OPENAI_API_KEY" },
};

export function createLlmClient(options: LlmClientOptions): LlmClient {
  const {
    mode,
    maxRetries = 3,
    fetch: send = fetch,
    sleep = (ms, signal) => delay(ms, undefined, signal ? { signal } : {}),
  } = options;
  const keys = { anthropic: options.anthropicApiKey, openai: options.openaiApiKey };

  return {
    async complete(request, { signal, onRetry } = {}) {
      if (mode === "mock") return mockResponse(request);

      const provider = providers[request.provider];
      const apiKey = keys[request.provider];
      if (!apiKey) {
        throw new LlmError("LLM_NOT_CONFIGURED", `${provider.keyName} is not set on the worker.`, false);
      }
      const timedOut = () => new LlmError("LLM_TIMEOUT", `Timed out waiting for ${provider.label}.`, true);

      for (let attempt = 0; ; attempt++) {
        let failure: LlmError;
        let retryAfterMs = 0;
        try {
          const response = await send(provider.url, {
            method: "POST",
            headers: { "content-type": "application/json", ...provider.headers(apiKey, request) },
            body: JSON.stringify(provider.body(request)),
            ...(signal ? { signal } : {}),
          });
          if (response.ok) return provider.parse(await response.json(), request);
          retryAfterMs = Number(response.headers.get("retry-after") ?? 0) * 1000 || 0;
          failure = await httpError(response, provider.label, provider.keyName, apiKey);
        } catch (error) {
          if (signal?.aborted) throw timedOut();
          if (error instanceof LlmError) throw error;
          // Network failure or unreadable response. The cause is not copied: it can echo request headers.
          failure = new LlmError("LLM_UNAVAILABLE", `Could not get a response from ${provider.label}.`, true);
        }

        if (!failure.retryable || attempt >= maxRetries) throw failure;
        // 1s, 2s, 4s… with jitter, or longer if the provider asked for it.
        const wait = Math.max(retryAfterMs, 1000 * 2 ** attempt + Math.random() * 250);
        await onRetry?.(`${failure.message} Retry ${attempt + 1} of ${maxRetries} in ${Math.round(wait / 1000)}s.`);
        try {
          await sleep(wait, signal);
        } catch {
          throw timedOut();
        }
      }
    },
  };
}

async function httpError(response: Response, label: string, keyName: string, apiKey: string) {
  const { status } = response;
  // Auth failures never quote the provider: its message can include part of the key.
  if (status === 401) return new LlmError("LLM_AUTH_FAILED", `${label} rejected the API key. Check ${keyName}.`, false);
  if (status === 403) {
    return new LlmError("LLM_PERMISSION_DENIED", `${label} denied access. Check what ${keyName} is allowed to use.`, false);
  }

  let detail = "";
  try {
    const body = (await response.json()) as { error?: { message?: unknown } };
    if (typeof body.error?.message === "string") detail = `: ${redact(body.error.message, apiKey).slice(0, 500)}`;
  } catch {
    // Not JSON (for example a proxy's HTML error page): the status is enough.
  }
  if (status === 429) return new LlmError("LLM_RATE_LIMITED", `${label} rate limit reached (HTTP 429)${detail}`, true);
  if (status >= 500) return new LlmError("LLM_UNAVAILABLE", `${label} server error (HTTP ${status})${detail}`, true);
  return new LlmError("LLM_REQUEST_REJECTED", `${label} rejected the request (HTTP ${status})${detail}`, false);
}

export function redact(text: string, apiKey: string) {
  return text.replaceAll(apiKey, "[redacted]").replace(/\bsk-[\w*-]{6,}/g, "[redacted]");
}

function mockResponse(request: LlmRequest): LlmResponse {
  const last = request.messages.at(-1);
  const prompt = last?.role === "user" ? last.content : "";
  const text = `Mock response to: ${prompt.slice(0, 200)}`;
  const inputTokens = Math.ceil((request.system.length + prompt.length) / 4);
  const outputTokens = Math.ceil(text.length / 4);
  return {
    provider: request.provider,
    model: request.model,
    text,
    toolCalls: [],
    stopReason: "end_turn",
    raw: null,
    usage: { inputTokens, outputTokens, providerUsage: { mock: true } },
  };
}
