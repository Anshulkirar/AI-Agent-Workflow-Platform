import { internalHeaders } from "@agentflow/tenancy";
import { CREDIT_PRICING, type TenantScope } from "@agentflow/types";

export type MeterCategory =
  | "agent_execution"
  | "workflow_execution"
  | "tool_call"
  | "document_processing"
  | "knowledge_storage";

/** Out of credits: retrying cannot help, unlike an unreachable meter. */
export class CreditsExhaustedError extends Error {
  constructor() {
    super("Organization credit balance is insufficient.");
    this.name = "CreditsExhaustedError";
  }
}

export function createMeter(authServiceUrl: string, internalToken: string) {
  /** The ledger applies each idempotency key once per organization, so calling again is free. */
  async function meter(
    scope: { organizationId: string; workspaceId?: string },
    category: MeterCategory,
    credits: number,
    idempotencyKey: string,
  ) {
    const response = await fetch(`${authServiceUrl.replace(/\/$/, "")}/internal/usage/deduct`, {
      method: "POST",
      headers: { "content-type": "application/json", ...internalHeaders(internalToken) },
      body: JSON.stringify({
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        idempotencyKey,
        category,
        credits,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 402) throw new CreditsExhaustedError();
    if (!response.ok) throw new Error(`Usage meter returned ${response.status}`);
  }

  return {
    meter,
    /** Keyed by run id: further attempts and redelivered queue jobs are not charged again. */
    chargeRun: (scope: TenantScope, runId: string, sourceType: "agent" | "workflow") =>
      meter(scope, `${sourceType}_execution`, CREDIT_PRICING[`${sourceType}_execution`], `run:${runId}`),
    chargeToolCall: (scope: TenantScope, runId: string, call: string | number) =>
      meter(scope, "tool_call", CREDIT_PRICING.tool_call, `tool:${runId}:${call}`),
  };
}
