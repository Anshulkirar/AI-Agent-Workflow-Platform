import { createPool } from "@agentflow/db";
import { createEmbeddingProvider, DIMENSIONS, toVector } from "@agentflow/embeddings";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/migrate.js";
import { SourcesRepository } from "../src/modules/sources/sources.repository.js";

/*
 * Needs PostgreSQL with pgvector: KNOWLEDGE_TEST_DATABASE_URL, pointing at a database whose name
 * ends in _test (its latest migration is rolled back and re-applied, and its rows are deleted).
 */
const url = process.env.KNOWLEDGE_TEST_DATABASE_URL;
const tenant = (workspaceId: string) => ({ organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId });
const MINE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const THEIRS = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

/** A unit vector at a chosen similarity to the query vector (1, 0, 0…). */
const at = (similarity: number) => {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  vector[0] = similarity;
  vector[1] = Math.sqrt(1 - similarity ** 2);
  return vector;
};

describe.skipIf(!url)("pgvector search", () => {
  const db = url ? createPool(url) : (null as never);
  const repository = new SourcesRepository(db);

  async function add(workspaceId: string, contents: string[], vectors: number[][], model = "test") {
    const source = randomUUID();
    await db.query(
      `INSERT INTO knowledge_sources (id, user_id, name, type, organization_id, workspace_id, status)
       VALUES ($1, $2, 'doc', 'text', $2, $3, 'ready')`,
      [source, tenant(workspaceId).organizationId, workspaceId],
    );
    for (const [index, content] of contents.entries()) {
      await db.query(
        "INSERT INTO knowledge_chunks (source_id, chunk_index, content, token_count, embedding, embedding_model) VALUES ($1,$2,$3,1,$4,$5)",
        [source, index, content, toVector(vectors[index]!), model],
      );
    }
  }

  beforeAll(async () => {
    if (!new URL(url!).pathname.endsWith("_test")) throw new Error("Refusing to use a database that is not a _test database.");
    const quiet = () => {};
    await migrate(url!, "up", quiet);
    await migrate(url!, "down", quiet);
    await migrate(url!, "up", quiet);
    await db.query("DELETE FROM knowledge_sources");
  }, 60_000);
  afterAll(async () => {
    await db.query("DELETE FROM knowledge_sources");
    await db.end();
  });

  it("creates a 1536-dimensional column with an HNSW cosine index that queries can use", async () => {
    const column = await db.query(
      "SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'knowledge_chunks'::regclass AND attname = 'embedding'",
    );
    expect(column.rows[0].type).toBe("vector(1536)");
    const index = await db.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'knowledge_chunks_embedding_idx'");
    expect(index.rows[0].indexdef).toContain("USING hnsw (embedding vector_cosine_ops)");

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const plan = await client.query(`EXPLAIN SELECT id FROM knowledge_chunks ORDER BY embedding <=> '${toVector(at(1))}' LIMIT 5`);
      expect(JSON.stringify(plan.rows)).toContain("knowledge_chunks_embedding_idx");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("returns the nearest chunks of the caller's workspace only, even when others are nearer", async () => {
    await add(THEIRS, Array.from({ length: 300 }, (_, i) => `theirs ${i}`), Array.from({ length: 300 }, (_, i) => at(0.99 - i / 10_000)));
    await add(MINE, ["far", "near"], [at(0.1), at(0.5)]);
    await add(MINE, ["another model"], [at(1)], "other");

    const found = await repository.search(tenant(MINE), at(1), "test", 5);
    expect(found.map((row) => row.content)).toEqual(["near", "far"]);
    expect(found[0]!.score).toBeCloseTo(0.5, 3);
  });

  it.skipIf(!process.env.OPENAI_API_KEY)("finds a chunk that shares no keywords with the query", async () => {
    const embedder = createEmbeddingProvider({ provider: "openai", apiKey: process.env.OPENAI_API_KEY });
    const contents = [
      "Customers can get their money back within fourteen days of buying.",
      "The office kitchen is restocked every Monday morning.",
      "Passwords must contain at least twelve characters.",
    ];
    await db.query("DELETE FROM knowledge_sources");
    await add(MINE, contents, await embedder.embed(contents), embedder.model);
    const [query] = await embedder.embed(["What is your refund policy?"]);
    expect((await repository.search(tenant(MINE), query!, embedder.model, 1))[0]!.content).toBe(contents[0]);
  }, 60_000);
});
