import type { Pool } from "@agentflow/db";
import { toVector, type EmbeddingProvider } from "@agentflow/embeddings";

/**
 * Embeds chunks that have no vector from the current model: those indexed before pgvector, or before
 * the model was changed. Until then they are not searchable.
 */
export async function backfillEmbeddings(db: Pool, embedder: EmbeddingProvider): Promise<number> {
  let total = 0;
  for (;;) {
    const { rows } = await db.query<{ id: string; content: string }>(
      "SELECT id, content FROM knowledge_chunks WHERE embedding IS NULL OR embedding_model IS DISTINCT FROM $1 LIMIT 100",
      [embedder.model],
    );
    if (!rows.length) return total;
    const vectors = await embedder.embed(rows.map((row) => row.content));
    for (const [index, row] of rows.entries()) {
      await db.query("UPDATE knowledge_chunks SET embedding = $2, embedding_model = $3 WHERE id = $1", [row.id, toVector(vectors[index]!), embedder.model]);
    }
    total += rows.length;
  }
}
