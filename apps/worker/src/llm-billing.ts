import { createLogger } from "@agentflow/observability";
import { internalHeaders } from "@agentflow/tenancy";
import type { TenantScope } from "@agentflow/types";
import { CreditsExhaustedError } from "./metering.js";

const log = createLogger("worker");

type Database = { query: (sql: string, values: unknown[]) => Promise<{ rows: unknown[] }> };

export type LlmCall = { provider: string; model: string; inputTokens: number; outputTokens: number };

type UsageRow = {
  run_id: string;
  step_id: string;
  organization_id: string;
  workspace_id: string;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
};

export type LlmCharge = { credits: number; shortfall: number };

/**
 * Reports each model call to the auth service, which prices and deducts it. The call is stored
 * first; `flush` re-sends whatever did not get through. `run id + step id` names a charge on both
 * sides, so a call is billed once however often it is recorded or sent.
 */
export function createLlmBilling(db: Database, authServiceUrl: string, internalToken: string) {
  const base = `${authServiceUrl.replace(/\/$/, "")}/internal/usage`;

  async function send(row: UsageRow): Promise<LlmCharge | null> {
    try {
      const response = await fetch(`${base}/llm`, {
        method: "POST",
        headers: { "content-type": "application/json", ...internalHeaders(internalToken) },
        body: JSON.stringify({
          organizationId: row.organization_id,
          workspaceId: row.workspace_id,
          runId: row.run_id,
          stepId: row.step_id,
          provider: row.provider,
          model: row.model,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`Usage meter returned ${response.status}`);
      const charge = (await response.json()) as LlmCharge;
      await db.query("UPDATE llm_usage SET billed_at = now() WHERE run_id = $1 AND step_id = $2", [row.run_id, row.step_id]);
      return charge;
    } catch (error) {
      log.error({ event: "llm_billing_deferred", runId: row.run_id, stepId: row.step_id, error: error instanceof Error ? error.message : String(error) }, "llm_billing_deferred");
      await db.query("UPDATE llm_usage SET billing_attempts = billing_attempts + 1 WHERE run_id = $1 AND step_id = $2", [row.run_id, row.step_id]);
      return null;
    }
  }

  return {
    /** Checked before a call, so an organization with nothing left cannot keep spending. */
    async assertCredits(organizationId: string) {
      const response = await fetch(`${base}/${organizationId}`, {
        headers: internalHeaders(internalToken),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`Usage meter returned ${response.status}`);
      const account = (await response.json()) as { balance_credits: number } | null;
      if (account && account.balance_credits < 1) throw new CreditsExhaustedError();
    },

    /** Returns the charge, or null when it is left for `flush`. */
    async record(scope: TenantScope, runId: string, stepId: string, call: LlmCall) {
      // A repeated step keeps its first record, matching the single charge it gets.
      await db.query(
        `INSERT INTO llm_usage (run_id, step_id, organization_id, workspace_id, provider, model, input_tokens, output_tokens)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (run_id, step_id) DO NOTHING`,
        [runId, stepId, scope.organizationId, scope.workspaceId, call.provider, call.model, call.inputTokens, call.outputTokens],
      );
      const { rows } = await db.query("SELECT * FROM llm_usage WHERE run_id = $1 AND step_id = $2 AND billed_at IS NULL", [runId, stepId]);
      return rows[0] ? send(rows[0] as UsageRow) : null;
    },

    async flush() {
      // Least-tried first, so a record that keeps failing cannot starve the rest.
      const { rows } = await db.query("SELECT * FROM llm_usage WHERE billed_at IS NULL ORDER BY billing_attempts, created_at LIMIT 100", []);
      for (const row of rows) await send(row as UsageRow);
    },
  };
}
