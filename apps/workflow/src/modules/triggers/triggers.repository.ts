import type { Pool } from "@agentflow/db";
import type { TenantContext, TenantScope, Trigger, TriggerEvent, TriggerKind } from "@agentflow/types";
import { AppError } from "../../errors.js";

const MAX_TRIGGERS_PER_WORKFLOW = 20;
/** A webhook sender may not queue faster than the worker drains, without limit. */
const MAX_PENDING_PER_TRIGGER = 500;

type Row = {
  id: string;
  workflow_id: string;
  type: TriggerKind;
  name: string;
  enabled: boolean;
  input: Record<string, unknown>;
  cron: string | null;
  timezone: string | null;
  next_run_at: Date | null;
  webhook_token: string | null;
  last_fired_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

// Listed by name so the sealed secret is never part of a response.
const COLUMNS =
  "id, workflow_id, type, name, enabled, input, cron, timezone, next_run_at, webhook_token, last_fired_at, created_at, updated_at";

const toTrigger = (row: Row): Trigger => ({
  id: row.id,
  workflowId: row.workflow_id,
  type: row.type,
  name: row.name,
  enabled: row.enabled,
  input: row.input,
  cron: row.cron,
  timezone: row.timezone,
  nextRunAt: row.enabled ? (row.next_run_at?.toISOString() ?? null) : null,
  webhookPath: row.webhook_token ? `/hooks/${row.webhook_token}` : null,
  lastFiredAt: row.last_fired_at?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

export type NewTrigger = {
  type: TriggerKind;
  name: string;
  enabled: boolean;
  input: Record<string, unknown>;
  cron: string | null;
  timezone: string | null;
  nextRunAt: Date | null;
  webhookToken: string | null;
  webhookSecret: Buffer | null;
};

export class TriggersRepository {
  constructor(private db: Pool) {}

  async list(scope: TenantScope, workflowId: string) {
    const { rows } = await this.db.query<Row>(
      `SELECT ${COLUMNS} FROM workflow_triggers
       WHERE workflow_id = $1 AND organization_id = $2 AND workspace_id = $3 ORDER BY created_at`,
      [workflowId, scope.organizationId, scope.workspaceId],
    );
    return rows.map(toTrigger);
  }

  async find(scope: TenantScope, workflowId: string, id: string) {
    const { rows } = await this.db.query<Row>(
      `SELECT ${COLUMNS} FROM workflow_triggers
       WHERE id = $1 AND workflow_id = $2 AND organization_id = $3 AND workspace_id = $4`,
      [id, workflowId, scope.organizationId, scope.workspaceId],
    );
    return rows[0] ? toTrigger(rows[0]) : null;
  }

  /** The caller has checked that the workflow is in this tenant. */
  async create(tenant: TenantContext, workflowId: string, trigger: NewTrigger) {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      // Locks the workflow so concurrent requests can't both take the last slot.
      await client.query("SELECT 1 FROM workflows WHERE id = $1 FOR UPDATE", [workflowId]);
      const count = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM workflow_triggers WHERE workflow_id = $1",
        [workflowId],
      );
      if (count.rows[0]!.count >= MAX_TRIGGERS_PER_WORKFLOW) {
        throw new AppError(409, "CONFLICT", `A workflow can have ${MAX_TRIGGERS_PER_WORKFLOW} triggers.`);
      }
      const { rows } = await client.query<Row>(
        `INSERT INTO workflow_triggers (workflow_id, organization_id, workspace_id, created_by, type, name, enabled,
           input, cron, timezone, next_run_at, webhook_token, webhook_secret)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING ${COLUMNS}`,
        [
          workflowId, tenant.organizationId, tenant.workspaceId, tenant.userId, trigger.type, trigger.name,
          trigger.enabled, JSON.stringify(trigger.input), trigger.cron, trigger.timezone, trigger.nextRunAt,
          trigger.webhookToken, trigger.webhookSecret,
        ],
      );
      await client.query("COMMIT");
      return toTrigger(rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async update(
    id: string,
    patch: { name: string; enabled: boolean; input: Record<string, unknown>; cron: string | null; timezone: string | null; nextRunAt: Date | null },
  ) {
    const { rows } = await this.db.query<Row>(
      `UPDATE workflow_triggers SET name = $2, enabled = $3, input = $4, cron = $5, timezone = $6, next_run_at = $7,
         updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, patch.name, patch.enabled, JSON.stringify(patch.input), patch.cron, patch.timezone, patch.nextRunAt],
    );
    return rows[0] ? toTrigger(rows[0]) : null;
  }

  async setSecret(id: string, sealed: Buffer) {
    await this.db.query("UPDATE workflow_triggers SET webhook_secret = $2, updated_at = now() WHERE id = $1", [id, sealed]);
  }

  async remove(id: string) {
    await this.db.query("DELETE FROM workflow_triggers WHERE id = $1", [id]);
  }

  async events(triggerId: string, limit: number) {
    const { rows } = await this.db.query<{
      id: string;
      source: TriggerKind;
      scheduled_for: Date | null;
      status: TriggerEvent["status"];
      reason: string | null;
      run_id: string | null;
      run_status: TriggerEvent["runStatus"];
      run_error: string | null;
      created_at: Date;
      finished_at: Date | null;
    }>(
      `SELECT id, source, scheduled_for, status, reason, run_id, run_status, run_error, created_at, finished_at
       FROM workflow_trigger_events WHERE trigger_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [triggerId, limit],
    );
    return rows.map((row): TriggerEvent => ({
      id: row.id,
      source: row.source,
      scheduledFor: row.scheduled_for?.toISOString() ?? null,
      status: row.status,
      reason: row.reason,
      runId: row.run_id,
      runStatus: row.run_status,
      runError: row.run_error,
      createdAt: row.created_at.toISOString(),
      finishedAt: row.finished_at?.toISOString() ?? null,
    }));
  }

  // --- Inbound webhooks. No signed-in user: the signature is the authentication. ---

  async findWebhook(token: string) {
    const { rows } = await this.db.query<{
      id: string;
      enabled: boolean;
      input: Record<string, unknown>;
      webhook_secret: Buffer;
      workflow_status: string;
    }>(
      `SELECT t.id, t.enabled, t.input, t.webhook_secret, w.status AS workflow_status
       FROM workflow_triggers t JOIN workflows w ON w.id = t.workflow_id
       WHERE t.webhook_token = $1 AND t.type = 'webhook'`,
      [token],
    );
    return rows[0] ?? null;
  }

  /** Queues one delivery for the worker. A repeat of one already received returns the first event. */
  async recordDelivery(triggerId: string, delivery: { input: unknown; deliveryId: string | null; signatureHash: Buffer }) {
    const existing = () =>
      this.db.query<{ id: string }>(
        "SELECT id FROM workflow_trigger_events WHERE trigger_id = $1 AND (signature_hash = $2 OR delivery_id = $3)",
        [triggerId, delivery.signatureHash, delivery.deliveryId],
      );
    const seen = (await existing()).rows[0];
    if (seen) return { id: seen.id, duplicate: true };

    const pending = await this.db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM workflow_trigger_events WHERE trigger_id = $1 AND status = 'pending'",
      [triggerId],
    );
    if (pending.rows[0]!.count >= MAX_PENDING_PER_TRIGGER) {
      throw new AppError(429, "RATE_LIMITED", "Too many deliveries are waiting. Try again shortly.");
    }
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO workflow_trigger_events (trigger_id, source, delivery_id, signature_hash, input)
       VALUES ($1, 'webhook', $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id`,
      [triggerId, delivery.deliveryId, delivery.signatureHash, JSON.stringify(delivery.input)],
    );
    // No row: the same delivery arrived at the same moment on another request.
    if (!rows[0]) return { id: (await existing()).rows[0]!.id, duplicate: true };
    await this.db.query("UPDATE workflow_triggers SET last_fired_at = now() WHERE id = $1", [triggerId]);
    return { id: rows[0].id, duplicate: false };
  }
}
