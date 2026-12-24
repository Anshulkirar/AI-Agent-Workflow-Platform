/*
 * Text → vector, shared by the worker (documents) and the knowledge service (queries): both must use
 * the same model, or their vectors cannot be compared.
 */

/** Must match the `vector(1536)` column in the knowledge database. */
export const DIMENSIONS = 1536;
const BATCH_SIZE = 100;
const MAX_ATTEMPTS = 4;

export interface EmbeddingProvider {
  /** Stored with every vector; only vectors of the same model are searched. */
  readonly model: string;
  /** One vector per text, in order. */
  embed(texts: string[]): Promise<number[][]>;
}

/** The message is safe to show to a user: it never contains the key or the provider's reply. */
export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

export type EmbeddingOptions = {
  provider: "openai" | "mock";
  apiKey?: string;
  model?: string;
  /** For OpenAI-compatible servers. */
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<unknown>;
};

export function createEmbeddingProvider(options: EmbeddingOptions): EmbeddingProvider {
  return options.provider === "mock" ? mockProvider() : openAiProvider(options);
}

function openAiProvider({
  apiKey,
  model = "text-embedding-3-small",
  baseUrl = "https://api.openai.com/v1",
  fetch: send = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: EmbeddingOptions): EmbeddingProvider {
  async function request(input: string[]): Promise<number[][]> {
    if (!apiKey) throw new EmbeddingError("Embeddings are not configured: set OPENAI_API_KEY.");
    for (let attempt = 1; ; attempt++) {
      let response: Response | null = null;
      try {
        response = await send(`${baseUrl.replace(/\/$/, "")}/embeddings`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          // Only the text-embedding-3 models can be asked for a size.
          body: JSON.stringify({ model, input, ...(model.startsWith("text-embedding-3") && { dimensions: DIMENSIONS }) }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch {}
      if (response?.ok) {
        const body = (await response.json()) as { data?: { index: number; embedding: number[] }[] };
        const vectors = [...(body.data ?? [])].sort((a, b) => a.index - b.index).map((item) => item.embedding);
        if (vectors.length !== input.length || vectors.some((vector) => vector?.length !== DIMENSIONS)) {
          throw new EmbeddingError(`The embedding model must return ${DIMENSIONS}-dimensional vectors.`);
        }
        return vectors;
      }
      const status = response?.status;
      if (status === 401 || status === 403) throw new EmbeddingError("The embedding provider rejected the API key.");
      const transient = !status || status === 429 || status >= 500;
      if (!transient || attempt === MAX_ATTEMPTS) {
        throw new EmbeddingError(status ? `The embedding provider returned ${status}.` : "Could not reach the embedding provider.");
      }
      const retryAfter = Number(response?.headers.get("retry-after"));
      await sleep(retryAfter > 0 ? Math.min(retryAfter * 1000, 30_000) : 500 * 2 ** attempt);
    }
  }

  return {
    model,
    async embed(texts) {
      const vectors: number[][] = [];
      for (let start = 0; start < texts.length; start += BATCH_SIZE) {
        vectors.push(...(await request(texts.slice(start, start + BATCH_SIZE))));
      }
      return vectors;
    },
  };
}

/** Offline stand-in for tests and demos. It matches shared words only — it is not semantic. */
function mockProvider(): EmbeddingProvider {
  const vector = (text: string) => {
    const result = new Array<number>(DIMENSIONS).fill(0);
    for (const token of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [""]) {
      let hash = 0;
      for (const char of token) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
      result[hash % DIMENSIONS]! += 1;
    }
    const length = Math.hypot(...result);
    return result.map((value) => value / length);
  };
  return { model: "mock", embed: async (texts) => texts.map(vector) };
}

/** The literal pgvector reads. */
export const toVector = (vector: number[]) => `[${vector.join(",")}]`;
