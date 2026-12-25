import { withTransaction, type Pool } from "@agentflow/db";
import {
  APPROVER_ROLES,
  approverRoles,
  canDecideApproval,
  type Approval,
  type ApprovalEvent,
  type ApprovalStatus,
  type ApproverRole,
  type TenantContext,
} from "@agentflow/types";
import { conflict, forbidden, notFound } from "../../errors.js";

type Row = {
  id: string;
  run_id: string;
  node_id: string;
  source_id: string;
  source_name: string;
  title: string;
  instructions: string;
  payload: unknown;
  approver_role: ApproverRole;
  require_different_person: boolean;
  requested_by: string;
  status: ApprovalStatus;
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  created_at: Date;
};

const SELECT = "SELECT a.*, r.source_id, r.source_name FROM run_approvals a JOIN execution_runs r ON r.id = a.run_id";

const rules = (row: Row) => ({
  approverRole: row.approver_role,
  requireDifferentPerson: row.require_different_person,
  requestedBy: row.requested_by,
});

const toApproval = (tenant: TenantContext, row: Row): Approval => ({
  id: row.id,
  runId: row.run_id,
  nodeId: row.node_id,
  workflowId: row.source_id,
  workflowName: row.source_name,
  title: row.title,
  instructions: row.instructions,
  payload: row.payload,
  ...rules(row),
  status: row.status,
  expiresAt: row.expires_at.toISOString(),
  decidedBy: row.decided_by,
  decidedAt: row.decided_at?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
  canDecide: row.status === "pending" && row.expires_at > new Date() && canDecideApproval(tenant, rules(row)),
});

export class ApprovalsRepository {
  constructor(private db: Pool) {}

  async list(
    tenant: TenantContext,
    filter: { status?: ApprovalStatus | undefined; runId?: string | undefined; actionable: boolean; page: number; pageSize: number },
  ) {
    const values: unknown[] = [tenant.organizationId, tenant.workspaceId];
    const clauses = ["a.organization_id = $1", "a.workspace_id = $2"];
    const bind = (value: unknown) => `$${values.push(value)}`;
    if (filter.status) clauses.push(`a.status = ${bind(filter.status)}`);
    if (filter.runId) clauses.push(`a.run_id = ${bind(filter.runId)}`);
    if (filter.actionable) {
      // The required roles this caller's role satisfies.
      const mine = APPROVER_ROLES.filter((required) => approverRoles(required).includes(tenant.role));
      clauses.push("a.status = 'pending'", "a.expires_at > now()", `a.approver_role = ANY(${bind(mine)}::text[])`);
      clauses.push(`(NOT a.require_different_person OR a.requested_by <> ${bind(tenant.userId)})`);
    }
    const where = clauses.join(" AND ");
    const total = await this.db.query<{ total: number }>(`SELECT count(*)::int AS total FROM run_approvals a WHERE ${where}`, values);
    const { rows } = await this.db.query<Row>(
      `${SELECT} WHERE ${where} ORDER BY (a.status = 'pending') DESC, a.created_at DESC, a.id
       LIMIT ${bind(filter.pageSize)} OFFSET ${bind((filter.page - 1) * filter.pageSize)}`,
      values,
    );
    return { total: total.rows[0]!.total, page: filter.page, pageSize: filter.pageSize, items: rows.map((row) => toApproval(tenant, row)) };
  }

  /** Another workspace's approval is as absent as one that doesn't exist. */
  private async row(tenant: TenantContext, id: string) {
    const { rows } = await this.db.query<Row>(`${SELECT} WHERE a.id = $1 AND a.organization_id = $2 AND a.workspace_id = $3`, [
      id,
      tenant.organizationId,
      tenant.workspaceId,
    ]);
    if (!rows[0]) throw notFound("Approval");
    return rows[0];
  }

  async find(tenant: TenantContext, id: string): Promise<Approval> {
    const approval = toApproval(tenant, await this.row(tenant, id));
    const events = await this.db.query<{ id: string; actor_id: string | null; action: ApprovalEvent["action"]; comment: string | null; created_at: Date }>(
      "SELECT id, actor_id, action, comment, created_at FROM approval_events WHERE approval_id = $1 ORDER BY id",
      [id],
    );
    return {
      ...approval,
      events: events.rows.map((event) => ({
        id: Number(event.id),
        actorId: event.actor_id,
        action: event.action,
        comment: event.comment,
        createdAt: event.created_at.toISOString(),
      })),
    };
  }

  async comment(tenant: TenantContext, id: string, comment: string) {
    await this.row(tenant, id);
    await this.db.query("INSERT INTO approval_events (approval_id, actor_id, action, comment) VALUES ($1, $2, 'commented', $3)", [
      id,
      tenant.userId,
      comment,
    ]);
  }

  /**
   * Records the decision and moves the run on, in one transaction. `resume` is true when this was the
   * last approval the run was waiting for and it should go back on the queue.
   */
  async decide(tenant: TenantContext, id: string, approve: boolean, comment: string | null) {
    const found = await this.row(tenant, id);
    return withTransaction(this.db, async (tx) => {
      // The run row is locked first everywhere, so decisions, timeouts and cancels take turns.
      const run = (await tx.query<{ status: string }>("SELECT status FROM execution_runs WHERE id = $1 FOR UPDATE", [found.run_id])).rows[0];
      const { rows } = await tx.query<Row & { expired: boolean }>(
        "SELECT *, expires_at <= now() AS expired FROM run_approvals WHERE id = $1 FOR UPDATE",
        [id],
      );
      const approval = rows[0]!;
      if (!canDecideApproval(tenant, rules(approval))) {
        throw forbidden(
          approval.require_different_person && approval.requested_by === tenant.userId
            ? "Someone other than the person who started the run has to decide this."
            : `Only the ${approval.approver_role} role or higher can decide this.`,
        );
      }
      if (approval.status !== "pending") throw conflict(`This request was already ${approval.status}.`);
      if (approval.expired) throw conflict("This request has expired.");
      if (run?.status !== "waiting_approval") throw conflict("The run is no longer waiting for approval.");

      const decided = approve ? "approved" : "rejected";
      await tx.query("UPDATE run_approvals SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1", [id, decided, tenant.userId]);
      await tx.query("INSERT INTO approval_events (approval_id, actor_id, action, comment) VALUES ($1, $2, $3, $4)", [id, tenant.userId, decided, comment]);

      if (approve) {
        // The node passes on what it was given.
        await tx.query(
          "UPDATE workflow_node_runs SET status = 'completed', output = input, attempt = 1, completed_at = now(), updated_at = now() WHERE run_id = $1 AND node_id = $2",
          [approval.run_id, approval.node_id],
        );
        const waiting = await tx.query("SELECT 1 FROM run_approvals WHERE run_id = $1 AND status = 'pending' LIMIT 1", [approval.run_id]);
        if (waiting.rows.length) return { runId: approval.run_id, resume: false };
        // Waiting isn't an attempt: give back the one the pause used.
        await tx.query(
          `UPDATE execution_runs SET status = 'queued', attempt = GREATEST(attempt - 1, 0),
             waiting_ms = waiting_ms + COALESCE(EXTRACT(EPOCH FROM (now() - paused_at)) * 1000, 0)::bigint,
             paused_at = NULL, updated_at = now() WHERE id = $1`,
          [approval.run_id],
        );
        return { runId: approval.run_id, resume: true };
      }

      const message = `"${approval.title}" was rejected.`;
      await tx.query(
        "UPDATE workflow_node_runs SET status = 'failed', error_message = $3, completed_at = now(), updated_at = now() WHERE run_id = $1 AND node_id = $2",
        [approval.run_id, approval.node_id, message],
      );
      await tx.query("UPDATE workflow_node_runs SET status = 'cancelled', completed_at = now(), updated_at = now() WHERE run_id = $1 AND status = 'waiting'", [approval.run_id]);
      await tx.query(
        `WITH cancelled AS (
           UPDATE run_approvals SET status = 'cancelled', decided_at = now() WHERE run_id = $1 AND status = 'pending' RETURNING id)
         INSERT INTO approval_events (approval_id, action) SELECT id, 'cancelled' FROM cancelled`,
        [approval.run_id],
      );
      await tx.query(
        `UPDATE execution_runs SET status = 'failed', error_code = 'APPROVAL_REJECTED', error_message = $2, completed_at = now(),
           duration_ms = GREATEST(0, EXTRACT(EPOCH FROM (COALESCE(paused_at, now()) - COALESCE(started_at, now()))) * 1000 - waiting_ms)::integer,
           paused_at = NULL, updated_at = now() WHERE id = $1`,
        [approval.run_id, message],
      );
      return { runId: approval.run_id, resume: false };
    });
  }
}
