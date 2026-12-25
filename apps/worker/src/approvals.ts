/*
 * Where a run stops for a person. The worker records what needs approving and lets the run go; the
 * execution service takes the decision and queues it again. The worker also expires what nobody
 * answered and asks the auth service to email the approvers.
 */
import { withTransaction, type Pool } from "@agentflow/db";
import { internalHeaders } from "@agentflow/tenancy";
import { APPROVER_ROLES, type ApproverRole, type TenantScope } from "@agentflow/types";
import type { ApprovalRequest, WorkflowGraph } from "./workflow-engine.js";

export const DEFAULT_TIMEOUT_HOURS = 24;

/** The node's settings, with anything unusable replaced by the safe default. */
export function approvalSettings(config: Record<string, unknown> = {}) {
  const hours = Number(config.timeoutHours);
  const role = config.approverRole as ApproverRole;
  return {
    approverRole: APPROVER_ROLES.includes(role) ? role : ("developer" as const),
    timeoutHours: hours > 0 && hours <= 720 ? hours : DEFAULT_TIMEOUT_HOURS,
    requireDifferentPerson: config.requireDifferentPerson === true,
    instructions: String(config.instructions ?? "").slice(0, 2000),
  };
}

/** False when this attempt no longer owns the run (cancelled or taken over). */
export function pauseRun(
  db: Pool,
  run: TenantScope & { id: string; userId: string; attempt: number },
  graph: WorkflowGraph,
  requests: ApprovalRequest[],
): Promise<boolean> {
  return withTransaction(db, async (tx) => {
    const paused = await tx.query(
      `UPDATE execution_runs SET status = $4, graph = $3, paused_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'running' AND attempt = $2`,
      // Without an approval the run waits only for a time or a child run.
      [run.id, run.attempt, JSON.stringify(graph), requests.length ? "waiting_approval" : "waiting"],
    );
    if (!paused.rowCount) {
      await tx.query("UPDATE workflow_node_runs SET status = 'cancelled', completed_at = now(), updated_at = now() WHERE run_id = $1 AND status = 'waiting'", [run.id]);
      return false;
    }
    for (const { node, input } of requests) {
      const settings = approvalSettings(node.data.config);
      const approval = await tx.query<{ id: string }>(
        `INSERT INTO run_approvals (run_id, node_id, organization_id, workspace_id, title, instructions, payload,
           approver_role, require_different_person, requested_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + make_interval(secs => $11))
         ON CONFLICT (run_id, node_id) DO NOTHING RETURNING id`,
        [run.id, node.id, run.organizationId, run.workspaceId, node.data.label || "Approval", settings.instructions,
          JSON.stringify(input ?? {}), settings.approverRole, settings.requireDifferentPerson, run.userId, settings.timeoutHours * 3600],
      );
      if (approval.rows[0]) {
        await tx.query("INSERT INTO approval_events (approval_id, actor_id, action) VALUES ($1, $2, 'requested')", [approval.rows[0].id, run.userId]);
      }
    }
    return true;
  });
}

/** Fails runs whose approval nobody answered in time. Returns the runs it ended. */
export async function expireApprovals(db: Pool): Promise<string[]> {
  const due = await db.query<{ id: string; run_id: string }>(
    "SELECT id, run_id FROM run_approvals WHERE status = 'pending' AND expires_at <= now() ORDER BY expires_at LIMIT 100",
  );
  const ended: string[] = [];
  for (const approval of due.rows) {
    const expired = await withTransaction(db, async (tx) => {
      // The run row first, as everywhere: a decision made this instant holds it.
      await tx.query("SELECT 1 FROM execution_runs WHERE id = $1 FOR UPDATE", [approval.run_id]);
      const taken = await tx.query<{ node_id: string }>(
        "UPDATE run_approvals SET status = 'expired', decided_at = now() WHERE id = $1 AND status = 'pending' RETURNING node_id",
        [approval.id],
      );
      if (!taken.rows[0]) return false;
      await tx.query("INSERT INTO approval_events (approval_id, action) VALUES ($1, 'expired')", [approval.id]);
      const message = "Nobody answered the approval request in time.";
      await tx.query(
        "UPDATE workflow_node_runs SET status = 'failed', error_message = $3, completed_at = now(), updated_at = now() WHERE run_id = $1 AND node_id = $2",
        [approval.run_id, taken.rows[0].node_id, message],
      );
      await tx.query("UPDATE workflow_node_runs SET status = 'cancelled', completed_at = now(), updated_at = now() WHERE run_id = $1 AND status = 'waiting'", [approval.run_id]);
      await tx.query(
        `WITH cancelled AS (
           UPDATE run_approvals SET status = 'cancelled', decided_at = now() WHERE run_id = $1 AND status = 'pending' RETURNING id)
         INSERT INTO approval_events (approval_id, action) SELECT id, 'cancelled' FROM cancelled`,
        [approval.run_id],
      );
      const failed = await tx.query(
        `UPDATE execution_runs SET status = 'failed', error_code = 'APPROVAL_TIMEOUT', error_message = $2, completed_at = now(),
           duration_ms = GREATEST(0, EXTRACT(EPOCH FROM (COALESCE(paused_at, now()) - COALESCE(started_at, now()))) * 1000 - waiting_ms)::integer,
           paused_at = NULL, updated_at = now()
         WHERE id = $1 AND status = 'waiting_approval'`,
        [approval.run_id, message],
      );
      return Boolean(failed.rowCount);
    });
    if (expired) ended.push(approval.run_id);
  }
  return ended;
}

/**
 * Has the auth service queue an email to everyone who may decide. An approval stays unmarked until
 * that succeeds, and auth ignores repeats, so this can safely be tried again.
 */
export async function notifyApprovers(db: Pool, auth: { url: string; token: string }, appUrl: string) {
  const pending = await db.query<{
    id: string; organization_id: string; approver_role: string; require_different_person: boolean; requested_by: string; source_name: string;
  }>(
    `SELECT a.id, a.organization_id, a.approver_role, a.require_different_person, a.requested_by, r.source_name
     FROM run_approvals a JOIN execution_runs r ON r.id = a.run_id
     WHERE a.status = 'pending' AND a.notified_at IS NULL ORDER BY a.created_at LIMIT 100`,
  );
  for (const approval of pending.rows) {
    const response = await fetch(new URL("/internal/notifications/approval", auth.url), {
      method: "POST",
      headers: { "content-type": "application/json", ...internalHeaders(auth.token) },
      body: JSON.stringify({
        approvalId: approval.id,
        organizationId: approval.organization_id,
        approverRole: approval.approver_role,
        ...(approval.require_different_person && { excludeUserId: approval.requested_by }),
        workflow: approval.source_name,
        url: `${appUrl.replace(/\/$/, "")}/approvals`,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Auth service returned ${response.status} for an approval notification`);
    await db.query("UPDATE run_approvals SET notified_at = now() WHERE id = $1", [approval.id]);
  }
}
