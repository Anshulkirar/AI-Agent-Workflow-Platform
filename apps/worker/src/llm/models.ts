import { LlmError, type ProviderName } from "./types.js";

/** Agent settings store only a model id, so the provider follows from its name. */
export function providerForModel(model: string): ProviderName {
  if (model.startsWith("claude-")) return "anthropic";
  if (/^(gpt-|chatgpt-|o\d)/.test(model)) return "openai";
  throw new LlmError(
    "LLM_UNSUPPORTED_MODEL",
    `Model "${model}" is not supported. Choose an Anthropic (claude-*) or OpenAI (gpt-*, o*) model.`,
    false,
  );
}

/** Newer reasoning models answer a custom temperature with HTTP 400. */
export function supportsTemperature(provider: ProviderName, model: string) {
  if (provider === "openai") return !/^(o\d|gpt-5)/.test(model);
  return /^claude-(3|haiku-4|sonnet-4|opus-4(-[0156])?(-\d{8})?$)/.test(model);
}
