import type { Pool } from "@agentflow/db";
import { lockStorageUsage, storageLimitBytes, storageLimitMessage, type PlanEntitlements } from "@agentflow/tenancy";
import { AppError } from "../../errors.js";
import { toVector } from "@agentflow/embeddings";
import type { TenantContext, TenantScope } from "@agentflow/types";

export type KnowledgeSourceRow = {
  id: string;
  user_id: string;
  name: string;
  type: "file" | "url" | "text";
  file_kind: string | null;
  source_url: string | null;
  storage_path: string | null;
  text_content: string | null;
  collection_id: string;
  tags: string[];
  size_bytes: string;
  pages: number | null;
  chunk_count: number;
  token_count: number;
  status: "queued" | "processing" | "ready" | "failed";
  stage: string | null;
  progress: number;
  error_message: string | null;
  attempts: number;
  preview: string;
  sync_schedule: string;
  created_at: Date;
  updated_at: Date;
  processed_at: Date | null;
};

export function toSource(row: KnowledgeSourceRow) {
  return {
    id: row.id,
    ownerId: row.user_id,
    name: row.name,
    type: row.type,
    fileKind: row.file_kind ?? undefined,
    url: row.source_url ?? undefined,
    collectionId: row.collection_id,
    tags: row.tags ?? [],
    sizeBytes: Number(row.size_bytes),
    pages: row.pages ?? undefined,
    chunks: row.chunk_count,
    tokens: row.token_count,
    status: row.status,
    stage: row.stage ?? undefined,
    progress: row.progress,
    error: row.error_message ?? undefined,
    attempts: row.attempts,
    preview: row.preview,
    syncSchedule: row.sync_schedule,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    processedAt: row.processed_at?.toISOString() ?? null,
  };
}

export class SourcesRepository {
  constructor(private db: Pool) {}

  async list(scope: TenantScope) {
    const result = await this.db.query<KnowledgeSourceRow>(
      "SELECT * FROM knowledge_sources WHERE organization_id = $1 AND workspace_id = $2 ORDER BY created_at DESC",
      [scope.organizationId, scope.workspaceId],
    );
    return result.rows.map(toSource);
  }

  async find(scope: TenantScope, id: string) {
    const result = await this.db.query<KnowledgeSourceRow>(
      "SELECT * FROM knowledge_sources WHERE id = $1 AND organization_id = $2 AND workspace_id = $3",
      [id, scope.organizationId, scope.workspaceId],
    );
    return result.rows[0] ? toSource(result.rows[0]) : null;
  }

  async create(tenant: TenantContext, input: {
    name: string;
    type: "file" | "url" | "text";
    collectionId: string;
    tags: string[];
    url?: string;
    fileKind?: string;
    storagePath?: string;
    textContent?: string;
    sizeBytes?: number;
  }, plan: PlanEntitlements) {
    const size = input.sizeBytes ?? Buffer.byteLength(input.textContent ?? "");
    const max = storageLimitBytes(plan);
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      if (max !== Infinity) {
        const used = await lockStorageUsage(client, tenant.workspaceId);
        // A URL counts 0 until the worker has fetched it, so it needs some room left to start.
        if (used + size > max || (input.type === "url" && used >= max)) {
          throw new AppError(402, "PLAN_LIMIT_REACHED", storageLimitMessage(plan));
        }
      }
      const result = await client.query<KnowledgeSourceRow>(
      `INSERT INTO knowledge_sources
       (user_id, name, type, file_kind, source_url, storage_path, text_content, collection_id, tags, size_bytes, stage, organization_id, workspace_id, status, progress)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'queued',0)
       RETURNING *`,
      [
        tenant.userId, input.name, input.type, input.fileKind ?? null, input.url ?? null,
        input.storagePath ?? null, input.textContent ?? null, input.collectionId,
        JSON.stringify(input.tags), size,
        input.type === "file" ? "uploading" : input.type === "url" ? "crawling" : "chunking",
        tenant.organizationId, tenant.workspaceId,
      ],
      );
      await client.query("COMMIT");
      return toSource(result.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async update(scope: TenantScope, id: string, input: Record<string, unknown>) {
    const fields: string[] = [];
    const values: unknown[] = [];
    const columns: Record<string, string> = { name: "name", collectionId: "collection_id", tags: "tags", syncSchedule: "sync_schedule" };
    for (const [key, column] of Object.entries(columns)) {
      if (input[key] !== undefined) {
        values.push(key === "tags" ? JSON.stringify(input[key]) : input[key]);
        fields.push(`${column} = $${values.length}`);
      }
    }
    if (!fields.length) return this.find(scope, id);
    values.push(id, scope.organizationId, scope.workspaceId);
    const result = await this.db.query<KnowledgeSourceRow>(
      `UPDATE knowledge_sources SET ${fields.join(", ")}, updated_at = now() WHERE id = $${values.length - 2} AND organization_id = $${values.length - 1} AND workspace_id = $${values.length} RETURNING *`,
      values,
    );
    return result.rows[0] ? toSource(result.rows[0]) : null;
  }

  async remove(scope: TenantScope, id: string) {
    const result = await this.db.query<{ storage_path: string | null }>(
      "DELETE FROM knowledge_sources WHERE id = $1 AND organization_id = $2 AND workspace_id = $3 RETURNING storage_path",
      [id, scope.organizationId, scope.workspaceId],
    );
    return result.rows[0]?.storage_path ?? null;
  }

  async retry(scope: TenantScope, id: string) {
    await this.db.query(
      "UPDATE knowledge_sources SET status = 'queued', stage = CASE WHEN type = 'file' THEN 'uploading' WHEN type = 'url' THEN 'crawling' ELSE 'chunking' END, progress = 0, error_message = NULL, updated_at = now() WHERE id = $1 AND organization_id = $2 AND workspace_id = $3",
      [id, scope.organizationId, scope.workspaceId],
    );
  }

  async associate(scope: TenantScope, id: string, agentId: string) {
    await this.db.query(
      "INSERT INTO knowledge_agent_associations (agent_id, source_id) SELECT $1, id FROM knowledge_sources WHERE id = $2 AND organization_id = $3 AND workspace_id = $4 ON CONFLICT DO NOTHING",
      [agentId, id, scope.organizationId, scope.workspaceId],
    );
  }

  async unassociate(scope: TenantScope, id: string, agentId: string) {
    const result = await this.db.query(
      "DELETE FROM knowledge_agent_associations WHERE agent_id = $1 AND source_id = $2 AND EXISTS (SELECT 1 FROM knowledge_sources WHERE id = $2 AND organization_id = $3 AND workspace_id = $4)",
      [agentId, id, scope.organizationId, scope.workspaceId],
    );
    return result.rowCount === 1;
  }

  /** The sources an agent has in this workspace: those its version lists, plus those attached to it here. */
  async linkedSources(scope: TenantScope, agentId: string, listed: string[]) {
    const result = await this.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM knowledge_sources
       WHERE organization_id = $1 AND workspace_id = $2
         AND (id = ANY($3::uuid[]) OR id IN (SELECT source_id FROM knowledge_agent_associations WHERE agent_id = $4))`,
      [scope.organizationId, scope.workspaceId, listed, agentId],
    );
    return result.rows;
  }

  /** Nearest chunks by cosine distance, within the caller's workspace only, optionally in some sources. */
  async search(scope: TenantScope, query: number[], model: string, limit: number, sourceIds?: string[]) {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      // The workspace filter applies after the index is read: without this, a workspace holding a
      // small share of all chunks could get too few results, or none.
      await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
      const result = await client.query<{
        id: string;
        source_id: string;
        source_name: string;
        source_type: string;
        file_kind: string | null;
        source_url: string | null;
        chunk_index: number;
        content: string;
        score: number;
      }>(
        `SELECT c.id, c.source_id, s.name AS source_name, s.type AS source_type, s.file_kind, s.source_url, c.chunk_index, c.content,
                1 - (c.embedding <=> $1::vector) AS score
         FROM knowledge_chunks c
         JOIN knowledge_sources s ON s.id = c.source_id
         WHERE s.organization_id = $2 AND s.workspace_id = $3 AND c.embedding_model = $4
           AND ($6::uuid[] IS NULL OR c.source_id = ANY($6::uuid[]))
         ORDER BY c.embedding <=> $1::vector
         LIMIT $5`,
        [toVector(query), scope.organizationId, scope.workspaceId, model, limit, sourceIds ?? null],
      );
      await client.query("COMMIT");
      return result.rows;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
