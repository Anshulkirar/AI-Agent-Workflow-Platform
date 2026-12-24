import { createEmbeddingProvider, DIMENSIONS } from "@agentflow/embeddings";
import { describe, expect, it } from "vitest";

const vector = new Array<number>(DIMENSIONS).fill(0);
const ok = (inputs: string[]) =>
  Response.json({ data: inputs.map((_, index) => ({ index, embedding: vector })).reverse() });
const provider = (fetch: typeof globalThis.fetch, apiKey = "test-key") =>
  createEmbeddingProvider({ provider: "openai", apiKey, fetch, sleep: async () => {} });

describe("OpenAI embeddings", () => {
  it("sends large inputs in batches of 100", async () => {
    const sizes: number[] = [];
    const embedder = provider(async (_url, init) => {
      const { input, dimensions } = JSON.parse(String(init!.body));
      expect(dimensions).toBe(DIMENSIONS);
      sizes.push(input.length);
      return ok(input);
    });
    expect(await embedder.embed(new Array<string>(230).fill("text"))).toHaveLength(230);
    expect(sizes).toEqual([100, 100, 30]);
  });

  it("retries rate limits and server errors", async () => {
    const replies = [new Response("", { status: 429 }), new Response("", { status: 500 }), ok(["a"])];
    expect(await provider(async () => replies.shift()!).embed(["a"])).toHaveLength(1);
    expect(replies).toHaveLength(0);
  });

  it("fails without retrying on a rejected key, and never repeats it", async () => {
    let calls = 0;
    const embedder = provider(async () => (calls++, new Response("bad key sk-secret", { status: 401 })), "sk-secret");
    await expect(embedder.embed(["a"])).rejects.toThrow(/^The embedding provider rejected the API key\.$/);
    expect(calls).toBe(1);
  });

  it("rejects vectors of another size", async () => {
    await expect(provider(async () => Response.json({ data: [{ index: 0, embedding: [1, 2] }] })).embed(["a"])).rejects.toThrow(/1536/);
  });

  it("says when no key is configured", async () => {
    await expect(provider(async () => ok(["a"]), "").embed(["a"])).rejects.toThrow(/OPENAI_API_KEY/);
  });
});
