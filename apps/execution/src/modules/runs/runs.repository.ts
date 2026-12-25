import { withTransaction, type Pool } from "@agentflow/db";
import type { TenantContext, TenantScope } from "@agentflow/types";

type RunRow = {
  id: string;
  user_id: string;
  source_type: "agent" | "workflow";
  source_id: string;
  source_name: string;
  trigger: string;
  status: "queued" | "running" | "waiting" | "waiting_approval" | "completed" | "failed" | "cancelled";
  input: unknown;
  output: unknown | null;
  error_code: string | null;
  error_message: string | null;
  timeout_ms: number;
  attempt: number;
  max_attempts: number;
  queued_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  duration_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  rerun_of: string | null;
  usage: unknown | null;
  citations: unknown[] | null;
  parent_run_id?: string | null;
  parent_node_id?: string | null;
  root_run_id?: string | null;
  depth?: number;
  workflow_version?: number | null;
  agent_version?: number | null;
  tools_disabled?: boolean;
  created_at: Date;
  updated_at: Date;
};

export function toRun(row: RunRow) {
  return {
    id: row.id,
    userId: row.user_id,
    source: { type: row.source_type, id: row.source_id, name: row.source_name },
    status: row.status,
    trigger: row.trigger,
    input: row.input,
    output: row.output,
    error:
      row.error_code || row.error_message
        ? { code: row.error_code, message: row.error_message }
        : undefined,
    timeoutMs: row.timeout_ms,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    queuedAt: row.queued_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    completedAt: row.completed_at?.toISOString() ?? null,
    durationMs: row.duration_ms,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    rerunOf: row.rerun_of ?? undefined,
    parentRunId: row.parent_run_id ?? undefined,
    parentNodeId: row.parent_node_id ?? undefined,
    rootRunId: row.root_run_id ?? undefined,
    depth: row.depth ?? 0,
    workflowVersion: row.workflow_version ?? undefined,
    agentVersion: row.agent_version ?? undefined,
    toolsDisabled: row.tools_disabled || undefined,
    usage: row.usage ?? undefined,
    citations: row.citations ?? undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export class RunsRepository {
  constructor(private db: Pool) {}

  async nodeRuns(runId: string) {
    const result = await this.db.query(
      "SELECT * FROM workflow_node_runs WHERE run_id=$1 ORDER BY created_at, node_id",
      [runId],
    );
    return result.rows.map((row) => ({
      ...row,
      input: row.input,
      output: row.output,
      durationMs: row.duration_ms,
      attempt: row.attempt,
      startedAt: row.started_at?.toISOString() ?? null,
      completedAt: row.completed_at?.toISOString() ?? null,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }));
  }

  async create(
    tenant: TenantContext,
    input: {
      sourceType: "agent" | "workflow";
      sourceId: string;
      sourceName: string;
      trigger: string;
      input: unknown;
      timeoutMs: number;
      maxAttempts: number;
      rerunOf?: string;
      idempotencyKey?: string;
      agentVersion?: number | undefined;
      disableTools?: boolean | undefined;
    },
  ) {
    const result = await this.db.query<RunRow>(
      `INSERT INTO execution_runs (user_id, source_type, source_id, source_name, trigger, input, timeout_ms, max_attempts, rerun_of, organization_id, workspace_id, idempotency_key, agent_version, tools_disabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (organization_id, workspace_id, user_id, idempotency_key) DO NOTHING RETURNING *`,
      [
        tenant.userId,
        input.sourceType,
        input.sourceId,
        input.sourceName,
        input.trigger,
        JSON.stringify(input.input),
        input.timeoutMs,
        input.maxAttempts,
        input.rerunOf ?? null,
        tenant.organizationId,
        tenant.workspaceId,
        input.idempotencyKey ?? null,
        input.agentVersion ?? null,
        input.disableTools ?? false,
      ],
    );
    // No row: a concurrent request with the same key inserted first.
    return result.rows[0] ? toRun(result.rows[0]) : null;
  }

  async findByIdempotencyKey(tenant: TenantContext, key: string) {
    const result = await this.db.query<RunRow>(
      `SELECT * FROM execution_runs
       WHERE organization_id = $1 AND workspace_id = $2 AND user_id = $3 AND idempotency_key = $4`,
      [tenant.organizationId, tenant.workspaceId, tenant.userId, key],
    );
    return result.rows[0] ? this.withLogs(result.rows[0]) : null;
  }

  async list(scope: TenantScope, limit = 200, before?: string) {
    const result = await this.db.query<RunRow>(
      `SELECT * FROM execution_runs
       WHERE organization_id = $1 AND workspace_id = $2 AND ($3::timestamptz IS NULL OR created_at < $3)
       ORDER BY created_at DESC LIMIT $4`,
      [scope.organizationId, scope.workspaceId, before ?? null, limit],
    );
    return Promise.all(result.rows.map((row) => this.withLogs(row)));
  }

  /** Runs started by this run's nodes, oldest first: one per sub-workflow node, one per loop iteration. */
  async children(scope: TenantScope, id: string) {
    const result = await this.db.query<RunRow>(
      `SELECT * FROM execution_runs WHERE parent_run_id = $1 AND organization_id = $2 AND workspace_id = $3
       ORDER BY created_at, id LIMIT 200`,
      [id, scope.organizationId, scope.workspaceId],
    );
    return result.rows.map(toRun);
  }

  async find(scope: TenantScope, id: string) {
    const result = await this.db.query<RunRow>(
      "SELECT * FROM execution_runs WHERE id = $1 AND organization_id = $2 AND workspace_id = $3",
      [id, scope.organizationId, scope.workspaceId],
    );
    return result.rows[0] ? this.withLogs(result.rows[0]) : null;
  }

  async raw(id: string) {
    const result = await this.db.query<RunRow>(
      "SELECT * FROM execution_runs WHERE id = $1",
      [id],
    );
    return result.rows[0] ? toRun(result.rows[0]) : null;
  }

  async cancel(scope: TenantScope, id: string) {
    const cancelled = await withTransaction(this.db, async (tx) => {
      const result = await tx.query<RunRow>(
        `UPDATE execution_runs SET status = 'cancelled', completed_at = COALESCE(completed_at, now()),
         duration_ms = CASE WHEN started_at IS NULL THEN 0 ELSE GREATEST(0, EXTRACT(EPOCH FROM (COALESCE(paused_at, now()) - started_at)) * 1000 - waiting_ms)::integer END,
         paused_at = NULL, updated_at = now()
         WHERE id = $1 AND organization_id = $2 AND workspace_id = $3 AND status IN ('queued', 'running', 'waiting', 'waiting_approval') RETURNING *`,
        [id, scope.organizationId, scope.workspaceId],
      );
      if (!result.rows[0]) return null;
      await tx.query(
        "UPDATE workflow_node_runs SET status='cancelled', completed_at=COALESCE(completed_at,now()),updated_at=now() WHERE run_id=$1 AND status IN ('pending','queued','running','waiting')",
        [id],
      );
      await tx.query(
        `WITH cancelled AS (
           UPDATE run_approvals SET status = 'cancelled', decided_at = now() WHERE run_id = $1 AND status = 'pending' RETURNING id)
         INSERT INTO approval_events (approval_id, action) SELECT id, 'cancelled' FROM cancelled`,
        [id],
      );
      return result.rows[0];
    });
    return cancelled ? this.withLogs(cancelled) : null;
  }

  async start(id: string) {
    await this.db.query(
      "UPDATE execution_runs SET status = 'running', attempt = attempt + 1, started_at = COALESCE(started_at, now()), updated_at = now() WHERE id = $1 AND status = 'queued'",
      [id],
    );
  }

  async complete(id: string, output: unknown) {
    await this.db.query(
      `UPDATE execution_runs SET status = 'completed', output = $2, completed_at = now(),
       duration_ms = GREATEST(0, EXTRACT(EPOCH FROM (now() - COALESCE(started_at, now()))) * 1000)::integer, updated_at = now() WHERE id = $1`,
      [id, JSON.stringify(output)],
    );
  }

  async fail(id: string, code: string, message: string, retryable: boolean) {
    const current = await this.raw(id);
    if (!current) return;
    if (retryable && current.attempt < current.maxAttempts) {
      await this.db.query(
        "UPDATE execution_runs SET status = 'queued', error_code = $2, error_message = $3, updated_at = now() WHERE id = $1",
        [id, code, message],
      );
      return;
    }
    await this.db.query(
      `UPDATE execution_runs SET status = 'failed', error_code = $2, error_message = $3, completed_at = now(),
       duration_ms = GREATEST(0, EXTRACT(EPOCH FROM (now() - COALESCE(started_at, now()))) * 1000)::integer, updated_at = now() WHERE id = $1`,
      [id, code, message],
    );
  }

  async addLog(id: string, level: string, message: string, stepId?: string) {
    const result = await this.db.query<{ at_ms: number }>(
      "INSERT INTO execution_logs (run_id, at_ms, level, message, step_id) SELECT $1, GREATEST(0, EXTRACT(EPOCH FROM (now() - started_at)) * 1000)::integer, $2, $3, $4 FROM execution_runs WHERE id = $1 RETURNING at_ms",
      [id, level, message, stepId ?? null],
    );
    return result.rows[0]?.at_ms ?? 0;
  }

  async logs(id: string) {
    const result = await this.db.query<{
      id: string;
      at_ms: number;
      level: string;
      message: string;
      step_id: string | null;
      created_at: Date;
      usage: unknown | null;
    }>(
      "SELECT id, at_ms, level, message, step_id, created_at, usage FROM execution_logs WHERE run_id = $1 ORDER BY id",
      [id],
    );
    return result.rows.map((log) => ({
      id: Number(log.id),
      atMs: log.at_ms,
      level: log.level,
      message: log.message,
      stepId: log.step_id ?? undefined,
      createdAt: log.created_at.toISOString(),
      usage: log.usage ?? undefined,
    }));
  }

  private async withLogs(row: RunRow) {
    return { ...toRun(row), logs: await this.logs(row.id) };
  }
}
