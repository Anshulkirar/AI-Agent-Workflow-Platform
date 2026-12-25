import { randomUUID } from "node:crypto";
import { withTransaction, type Pool } from "@agentflow/db";
import type { TenantContext, TenantScope } from "@agentflow/types";
import { recordAudit } from "../audit/audit.js";
import type { z } from "zod";
import type { datasetSchema } from "./evaluations.schemas.js";
import type { RunsClient } from "./runs-client.js";
import { score, type Check } from "./scoring.js";

type Dataset = z.infer<typeof datasetSchema>;
type TestCase = { id: string; name: string; input: string; check: Check; expected: string };

const DATASET = `SELECT id, name, cases, created_at AS "createdAt", updated_at AS "updatedAt" FROM agent_eval_datasets`;

// Metrics are worked out from the results, so they can never disagree with them.
const EVALUATION = `SELECT e.id, e.dataset_id AS "datasetId", e.dataset_name AS "datasetName", e.agent_version AS version,
    e.allow_tools AS "allowTools", e.started_by AS "startedBy", e.created_at AS "createdAt",
    count(r.*)::int AS total,
    count(*) FILTER (WHERE r.status = 'pending')::int AS pending,
    count(*) FILTER (WHERE r.status = 'passed')::int AS passed,
    count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
    count(*) FILTER (WHERE r.status = 'error')::int AS errors,
    round(avg(r.duration_ms) FILTER (WHERE r.status <> 'error'))::int AS "avgDurationMs",
    COALESCE(sum(r.prompt_tokens), 0)::int AS "promptTokens",
    COALESCE(sum(r.completion_tokens), 0)::int AS "completionTokens"
  FROM agent_evaluations e JOIN agents a ON a.id = e.agent_id JOIN agent_eval_results r ON r.evaluation_id = e.id
  WHERE e.agent_id = $1 AND a.organization_id = $2 AND a.workspace_id = $3`;

/** `passRate` is over the cases that have a verdict; an error counts against the version. */
const withPassRate = <T extends { passed: number; failed: number; errors: number }>(row: T) => {
  const judged = row.passed + row.failed + row.errors;
  return { ...row, passRate: judged ? Math.round((row.passed / judged) * 1000) / 10 : null };
};

export class EvaluationsRepository {
  constructor(private db: Pool, private runs: RunsClient) {}

  private scope = (scope: TenantScope, agentId: string) => [agentId, scope.organizationId, scope.workspaceId];

  async datasets(scope: TenantScope, agentId: string) {
    const { rows } = await this.db.query(
      `${DATASET} WHERE agent_id = $1 AND organization_id = $2 AND workspace_id = $3 ORDER BY created_at DESC`,
      this.scope(scope, agentId),
    );
    return rows;
  }

  /** Creates, or with `datasetId` replaces. Null when there is no such dataset for this agent. */
  async saveDataset(tenant: TenantContext, agentId: string, dataset: Dataset, datasetId?: string) {
    const cases = JSON.stringify(dataset.cases.map((test) => ({ ...test, id: test.id ?? randomUUID() })));
    return withTransaction(this.db, async (tx) => {
      const saved = datasetId
        ? await tx.query<{ id: string }>(
            `UPDATE agent_eval_datasets SET name = $4, cases = $5, updated_at = now()
             WHERE agent_id = $1 AND organization_id = $2 AND workspace_id = $3 AND id = $6 RETURNING id`,
            [...this.scope(tenant, agentId), dataset.name, cases, datasetId],
          )
        : await tx.query<{ id: string }>(
            "INSERT INTO agent_eval_datasets (agent_id, organization_id, workspace_id, name, cases, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
            [...this.scope(tenant, agentId), dataset.name, cases, tenant.userId],
          );
      const id = saved.rows[0]?.id;
      if (!id) return null;
      await recordAudit(tx, tenant, agentId, datasetId ? "dataset.updated" : "dataset.created", { datasetId: id, name: dataset.name, cases: dataset.cases.length });
      return (await tx.query(`${DATASET} WHERE id = $1`, [id])).rows[0];
    });
  }

  async removeDataset(tenant: TenantContext, agentId: string, datasetId: string) {
    return withTransaction(this.db, async (tx) => {
      const { rows } = await tx.query<{ name: string }>(
        "DELETE FROM agent_eval_datasets WHERE agent_id = $1 AND organization_id = $2 AND workspace_id = $3 AND id = $4 RETURNING name",
        [...this.scope(tenant, agentId), datasetId],
      );
      if (rows[0]) await recordAudit(tx, tenant, agentId, "dataset.deleted", { datasetId, name: rows[0].name });
      return Boolean(rows[0]);
    });
  }

  /** Null when the dataset or the version is not this agent's. */
  async start(tenant: TenantContext, agentId: string, datasetId: string, version: number, allowTools: boolean) {
    const id = await withTransaction(this.db, async (tx) => {
      const found = await tx.query<{ name: string; cases: TestCase[] }>(
        `SELECT d.name, d.cases FROM agent_eval_datasets d JOIN agent_versions v ON v.agent_id = d.agent_id AND v.version = $5
         WHERE d.agent_id = $1 AND d.organization_id = $2 AND d.workspace_id = $3 AND d.id = $4`,
        [...this.scope(tenant, agentId), datasetId, version],
      );
      const dataset = found.rows[0];
      if (!dataset) return null;
      const evaluation = await tx.query<{ id: string }>(
        "INSERT INTO agent_evaluations (agent_id, dataset_id, dataset_name, agent_version, allow_tools, started_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
        [agentId, datasetId, dataset.name, version, allowTools, tenant.userId],
      );
      const evaluationId = evaluation.rows[0]!.id;
      for (const [position, test] of dataset.cases.entries()) {
        await tx.query("INSERT INTO agent_eval_results (evaluation_id, case_id, position, test_case) VALUES ($1,$2,$3,$4)", [
          evaluationId, test.id, position, JSON.stringify(test),
        ]);
      }
      await recordAudit(tx, tenant, agentId, "evaluation.started", { evaluationId, datasetId, version, allowTools });
      return evaluationId;
    });
    return id && this.find(tenant, agentId, id);
  }

  /**
   * Starts any case that has no run yet and collects the ones that finished. Called whenever the
   * evaluation is read, so a request that died half-way is completed by the next one.
   */
  private async reconcile(tenant: TenantContext, agentId: string, evaluation: { id: string; version: number; allowTools: boolean; startedBy: string }) {
    const { rows } = await this.db.query<{ case_id: string; test_case: TestCase; run_id: string | null }>(
      "SELECT case_id, test_case, run_id FROM agent_eval_results WHERE evaluation_id = $1 AND status = 'pending' ORDER BY position",
      [evaluation.id],
    );
    const settle = (caseId: string, status: string, fields: { output?: string; error?: string; durationMs?: number; promptTokens?: number; completionTokens?: number }) =>
      this.db.query(
        `UPDATE agent_eval_results SET status = $3, output = $4, error = $5, duration_ms = $6, prompt_tokens = $7, completion_tokens = $8
         WHERE evaluation_id = $1 AND case_id = $2 AND status = 'pending'`,
        [evaluation.id, caseId, status, fields.output ?? null, fields.error ?? null, fields.durationMs ?? null, fields.promptTokens ?? null, fields.completionTokens ?? null],
      );

    for (const result of rows) {
      if (!result.run_id) {
        // Runs belong to whoever started the evaluation, so only their requests start them.
        if (evaluation.startedBy !== tenant.userId) continue;
        const started = await this.runs.start(tenant, `eval:${evaluation.id}:${result.case_id}`, {
          agentId, version: evaluation.version, input: result.test_case.input, disableTools: !evaluation.allowTools,
        });
        if ("error" in started) await settle(result.case_id, "error", { error: started.error });
        else await this.db.query("UPDATE agent_eval_results SET run_id = $3 WHERE evaluation_id = $1 AND case_id = $2", [evaluation.id, result.case_id, started.id]);
        continue;
      }
      const run = await this.runs.get(tenant, result.run_id);
      if (!run) await settle(result.case_id, "error", { error: "The run no longer exists." });
      else if (run.status === "completed") {
        const output = (typeof run.output === "string" ? run.output : JSON.stringify(run.output ?? "")).slice(0, 20_000);
        const { check, expected } = result.test_case;
        await settle(result.case_id, score(check, expected, output), { output, durationMs: run.durationMs, promptTokens: run.promptTokens, completionTokens: run.completionTokens });
      } else if (run.status === "failed" || run.status === "cancelled") {
        await settle(result.case_id, "error", { error: run.error?.message ?? `The run was ${run.status}.`, durationMs: run.durationMs, promptTokens: run.promptTokens, completionTokens: run.completionTokens });
      }
    }
  }

  private async summary(scope: TenantScope, agentId: string, id: string) {
    const { rows } = await this.db.query(`${EVALUATION} AND e.id = $4 GROUP BY e.id`, [...this.scope(scope, agentId), id]);
    return rows[0] ? withPassRate(rows[0]) : null;
  }

  async find(tenant: TenantContext, agentId: string, id: string) {
    let evaluation = await this.summary(tenant, agentId, id);
    if (!evaluation) return null;
    if (evaluation.pending) {
      // The execution service being down leaves cases pending; it does not hide the results.
      await this.reconcile(tenant, agentId, evaluation).catch(() => {});
      evaluation = (await this.summary(tenant, agentId, id))!;
    }
    const { rows } = await this.db.query(
      `SELECT case_id AS "caseId", test_case AS "case", run_id AS "runId", status, output, error, duration_ms AS "durationMs",
         prompt_tokens AS "promptTokens", completion_tokens AS "completionTokens"
       FROM agent_eval_results WHERE evaluation_id = $1 ORDER BY position`,
      [id],
    );
    return { ...evaluation, results: rows };
  }

  async list(tenant: TenantContext, agentId: string) {
    const query = () => this.db.query(`${EVALUATION} GROUP BY e.id ORDER BY e.created_at DESC LIMIT 50`, this.scope(tenant, agentId));
    let { rows } = await query();
    // Evaluations nobody has opened are brought up to date too, a few at a time.
    const unfinished = rows.filter((row) => row.pending).slice(0, 3);
    if (unfinished.length) {
      for (const evaluation of unfinished) await this.reconcile(tenant, agentId, evaluation).catch(() => {});
      ({ rows } = await query());
    }
    return rows.map(withPassRate);
  }
}
