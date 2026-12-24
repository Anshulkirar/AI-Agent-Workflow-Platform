/**
 * What an LLM call costs, per provider and model. Data and arithmetic only: how and when a call is
 * charged lives in the metering service.
 */
export type LlmProvider = "anthropic" | "openai";

/** USD per million tokens. `long` replaces the rates once a prompt is larger than `above`. */
type Rate = { input: number; output: number; long?: { above: number; input: number; output: number } };

/** 1000 credits buy 1 USD of provider list price. Raise it to charge a margin. */
export const CREDITS_PER_USD = 1000;

export const LLM_RATES: Record<LlmProvider, Record<string, Rate>> = {
  // Anthropic first-party list prices, as of December 2026.
  anthropic: {
    "claude-fable-5-2": { input: 8, output: 40 },
    "claude-fable-5-1": { input: 10, output: 50 },
    "claude-fable-5": { input: 10, output: 50 },
    "claude-opus-5-6": { input: 4, output: 20 },
    "claude-opus-5-5": { input: 4, output: 20 },
    "claude-opus-5": { input: 5, output: 25 },
    "claude-opus-4-8": { input: 5, output: 25 },
    "claude-opus-4-7": { input: 5, output: 25 },
    "claude-opus-4-6": { input: 5, output: 25 },
    "claude-sonnet-5-6": { input: 2, output: 10 },
    "claude-sonnet-5-5": { input: 2, output: 10 },
    "claude-sonnet-5": { input: 2, output: 10 },
    "claude-sonnet-4-6": { input: 3, output: 15 },
    "claude-haiku-5-5": { input: 0.1, output: 0.5, long: { above: 100_000, input: 0.5, output: 2.5 } },
    "claude-haiku-4-5": { input: 1, output: 5 },
  },
  // TODO verify against OpenAI's current price list before charging real customers.
  openai: {
    "gpt-4o": { input: 2.5, output: 10 },
    "gpt-4o-mini": { input: 0.15, output: 0.6 },
  },
};

/** For a model missing above. Deliberately high, so a new model is never free or cheap by accident. */
const UNLISTED_RATE: Rate = { input: 10, output: 50 };

export function priceLlmCall(provider: LlmProvider, model: string, inputTokens: number, outputTokens: number) {
  // Providers answer with dated snapshot ids ("gpt-4o-mini-2024-07-18").
  const family = model.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, "");
  const listed = LLM_RATES[provider][family];
  const rate = listed ?? UNLISTED_RATE;
  const { input, output } = rate.long && inputTokens > rate.long.above ? rate.long : rate;
  const exact = ((inputTokens * input + outputTokens * output) * CREDITS_PER_USD) / 1_000_000;
  // Credits are whole: each call rounds up, with a minimum of one. toFixed drops float noise first.
  const credits = Math.max(1, Math.ceil(Number(exact.toFixed(6))));
  return { credits, inputUsdPerMTok: input, outputUsdPerMTok: output, creditsPerUsd: CREDITS_PER_USD, listed: Boolean(listed) };
}
