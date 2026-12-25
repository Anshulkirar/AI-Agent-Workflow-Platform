import { tenantHeaders } from "@agentflow/tenancy";
import type { TenantContext } from "@agentflow/types";

export type EvalRun = {
  status: string;
  output?: unknown;
  error?: { message?: string | null };
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
};

export type RunsClient = {
  /** The same key gives the same run back, so a case is never run or charged twice. */
  start: (tenant: TenantContext, key: string, run: { agentId: string; version: number; input: string; disableTools: boolean }) => Promise<{ id: string } | { error: string }>;
  get: (tenant: TenantContext, id: string) => Promise<EvalRun | null>;
};

/** Calls the execution service as the user, who is checked there again. */
export function createRunsClient(baseUrl: string): RunsClient {
  const url = `${baseUrl.replace(/\/$/, "")}/runs`;
  return {
    async start(tenant, key, { agentId, version, input, disableTools }) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key, ...tenantHeaders(tenant) },
        body: JSON.stringify({ sourceType: "agent", sourceId: agentId, input, trigger: "test", agentVersion: version, disableTools }),
        signal: AbortSignal.timeout(10_000),
      });
      const body = (await response.json().catch(() => null)) as { id?: string; error?: { message?: string } } | null;
      return response.ok && body?.id ? { id: body.id } : { error: body?.error?.message ?? `The run could not be started (${response.status}).` };
    },
    async get(tenant, id) {
      const response = await fetch(`${url}/${id}`, { headers: tenantHeaders(tenant), signal: AbortSignal.timeout(10_000) });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Execution service returned ${response.status}`);
      return (await response.json()) as EvalRun;
    },
  };
}
