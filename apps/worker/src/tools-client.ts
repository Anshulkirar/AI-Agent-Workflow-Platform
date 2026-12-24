import { internalHeaders } from "@agentflow/tenancy";
import type { TenantScope } from "@agentflow/types";

export type RunContext = { runId: string; tenant: TenantScope & { userId: string } };

export type AgentTool = { id: string; name: string; description: string; inputSchema: Record<string, unknown> };

export type ToolOutcome = { ok: true; result: unknown } | { ok: false; error: string };

export type ToolsClient = {
  list: (context: RunContext, agentId: string, toolIds: string[]) => Promise<AgentTool[]>;
  /** A failed tool is an outcome, not an exception: the model is told and can react. */
  execute: (context: RunContext, agentId: string, toolId: string, input: unknown, signal: AbortSignal) => Promise<ToolOutcome>;
};

export function createToolsClient(baseUrl: string, internalToken: string): ToolsClient {
  const post = (path: string, body: unknown, signal: AbortSignal) =>
    fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...internalHeaders(internalToken) },
      body: JSON.stringify(body),
      signal,
    });

  return {
    async list({ tenant }, agentId, toolIds) {
      const response = await post(`/internal/agents/${agentId}/tools`, { ...tenant, toolIds }, AbortSignal.timeout(10_000));
      if (!response.ok) throw new Error(`Tools service returned ${response.status}`);
      return (await response.json()) as AgentTool[];
    },
    async execute({ tenant, runId }, agentId, toolId, input, signal) {
      try {
        const response = await post(`/internal/tools/${toolId}/execute`, { ...tenant, runId, agentId, input }, signal);
        const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
        if (response.ok) return { ok: true, result: body.result ?? null };
        return { ok: false, error: body.error?.message ?? `Tools service returned ${response.status}.` };
      } catch {
        return { ok: false, error: signal.aborted ? "The tool did not finish in time." : "The tools service could not be reached." };
      }
    },
  };
}
