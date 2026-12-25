import type { Pool, PoolClient } from "@agentflow/db";
import type { TenantContext, TenantScope } from "@agentflow/types";

export type AuditAction =
  | "version.created"
  | "version.rolled_back"
  | "version.activated"
  | "agent.deleted"
  | "dataset.created"
  | "dataset.updated"
  | "dataset.deleted"
  | "evaluation.started";

/** Pass the transaction's client, so a change and its record are saved together or not at all. */
export async function recordAudit(
  db: Pool | PoolClient, tenant: TenantContext, agentId: string, action: AuditAction, details: Record<string, unknown> = {},
) {
  await db.query(
    "INSERT INTO agent_audit_events (organization_id, workspace_id, agent_id, actor_id, action, details) VALUES ($1,$2,$3,$4,$5,$6)",
    [tenant.organizationId, tenant.workspaceId, agentId, tenant.userId, action, JSON.stringify(details)],
  );
}

export async function listAudit(db: Pool, scope: TenantScope, agentId: string) {
  const { rows } = await db.query(
    `SELECT id::int AS id, actor_id AS "actorId", action, details, created_at AS "createdAt" FROM agent_audit_events
     WHERE agent_id = $1 AND organization_id = $2 AND workspace_id = $3 ORDER BY agent_audit_events.id DESC LIMIT 100`,
    [agentId, scope.organizationId, scope.workspaceId],
  );
  return rows;
}
