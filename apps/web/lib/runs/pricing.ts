/** US dollars per million tokens, list prices. An estimate: discounts and cache pricing are ignored. */
const prices: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "gpt-4o": { input: 2.5, output: 10 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
};

export function estimateCost(model: string, promptTokens: number, completionTokens: number): number | null {
  // Providers may answer with a dated id such as "gpt-4o-mini-2024-07-18": take the longest match.
  const key = Object.keys(prices)
    .filter((name) => model === name || model.startsWith(`${name}-20`))
    .sort((a, b) => b.length - a.length)[0];
  const price = key ? prices[key] : undefined;
  return price ? (promptTokens * price.input + completionTokens * price.output) / 1_000_000 : null;
}

export function formatCost(cost: number | null) {
  if (cost === null) return "—";
  return cost > 0 && cost < 0.0001 ? "< $0.0001" : `$${cost.toFixed(4)}`;
}
