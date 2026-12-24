import { withTransaction, type Pool } from "@agentflow/db";
import { AppError } from "../../errors.js";
import { enqueue } from "../notifications/notifications.repository.js";
import { syncAllowance, UNLIMITED_CREDITS } from "./allowance.js";

export type MeterCategory =
  | "workflow_execution"
  | "ai_tokens"
  | "agent_execution"
  | "tool_call"
  | "knowledge_storage"
  | "document_processing"
  | "api_request"
  | "credit_purchase"
  | "credit_adjustment";

export function createMeteringService(db: Pool) {
  return {
    deduct: async (
      organizationId: string,
      idempotencyKey: string,
      category: MeterCategory,
      credits: number,
      description = "",
      metadata: unknown = {},
      workspaceId?: string,
      /** For work already done: take what is there and record the rest as a shortfall. */
      allowPartial = false,
    ) => {
      if (!Number.isSafeInteger(credits) || credits <= 0) {
        throw new AppError(400, "BAD_REQUEST", "Credit amount must be a positive integer.");
      }
      return withTransaction(db, async (tx) => {
        if (workspaceId) {
          const owned = await tx.query("SELECT 1 FROM workspaces WHERE id=$1 AND organization_id=$2", [workspaceId, organizationId]);
          if (!owned.rowCount) throw new AppError(404, "NOT_FOUND", "Workspace not found in this organization.");
        }
        const row = await syncAllowance(tx, organizationId);
        if (!row) throw new AppError(404, "NOT_FOUND", "Usage account not found.");

        const existing = await tx.query<{ balance_after: number; credits: number; metadata: { shortfall?: number } }>(
          "SELECT balance_after, credits, metadata FROM usage_ledger WHERE organization_id=$1 AND idempotency_key=$2",
          [organizationId, idempotencyKey],
        );
        const previous = existing.rows[0];
        if (previous) {
          return { duplicate: true, balance: previous.balance_after, credits: -previous.credits, shortfall: previous.metadata.shortfall ?? 0 };
        }
        if (row.balance_credits < credits && !allowPartial) {
          const recipients = await tx.query<{ email: string; name: string }>(
            `SELECT u.email,u.name FROM memberships m JOIN users u ON u.id=m.user_id
             WHERE m.organization_id=$1 AND m.role IN ('owner','admin')`,
            [organizationId],
          );
          for (const recipient of recipients.rows) await enqueue(tx, {
            dedupeKey:`usage_limit:${organizationId}:${row.period_end.toISOString()}`,
            recipientEmail:recipient.email,recipientName:recipient.name,
            template:"usage_limit",subject:"Usage limit reached",variables:{},
          });
          throw new AppError(402, "PAYMENT_REQUIRED", "Organization credit balance is insufficient.");
        }

        const charged = Math.min(credits, row.balance_credits);
        const shortfall = credits - charged;
        const balance = row.balance_credits - charged;
        await tx.query(
          `INSERT INTO usage_ledger
             (organization_id,idempotency_key,category,credits,balance_after,description,metadata,workspace_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [organizationId, idempotencyKey, category, -charged, balance, description, JSON.stringify(allowPartial ? { ...(metadata as object), shortfall } : metadata), workspaceId ?? null],
        );
        const fromPlan = Math.min(charged, Math.max(0, row.plan_credits - row.plan_credits_used));
        await tx.query(
          `UPDATE usage_accounts SET balance_credits=$2, plan_credits_used=plan_credits_used+$3,
           purchased_credits=GREATEST(0, purchased_credits-$4), updated_at=now() WHERE organization_id=$1`,
          [organizationId, balance, fromPlan, charged - fromPlan],
        );
        if (balance <= row.low_credit_threshold) {
          const recipients = await tx.query<{ email: string; name:string }>(
            `SELECT u.email,u.name FROM memberships m JOIN users u ON u.id=m.user_id
             WHERE m.organization_id=$1 AND m.role IN ('owner','admin')`,
            [organizationId],
          );
          for (const recipient of recipients.rows) await enqueue(tx,{
            dedupeKey:`low_credits:${organizationId}:${row.period_end.toISOString()}`,
            recipientEmail:recipient.email,recipientName:recipient.name,
            template:"low_credits",subject:"Low credit balance",variables:{balance},
          });
        }
        return { duplicate: false, balance, credits: charged, shortfall, low: balance <= row.low_credit_threshold };
      });
    },

    addCredits: async (organizationId: string, credits: number, paymentId?: string, metadata: unknown = {}) => {
      if (!Number.isSafeInteger(credits) || credits <= 0) throw new AppError(400, "BAD_REQUEST", "Credit amount must be positive.");
      return withTransaction(db, async (tx) => {
        const account = await syncAllowance(tx, organizationId);
        if (!account) throw new AppError(404, "NOT_FOUND", "Usage account not found.");
        const key = `credit-purchase:${paymentId ?? `${organizationId}:${Date.now()}:${credits}`}`;
        const existing = await tx.query<{ id: string }>("SELECT id FROM usage_ledger WHERE organization_id=$1 AND idempotency_key=$2", [organizationId, key]);
        if (existing.rows[0]) return { duplicate: true };
        const balance = Math.min(UNLIMITED_CREDITS, account.balance_credits + credits);
        await tx.query(
          `INSERT INTO usage_ledger (organization_id,idempotency_key,category,credits,balance_after,description,metadata)
           VALUES ($1,$2,'credit_purchase',$3,$4,'Additional credits purchased',$5)`,
          [organizationId, key, credits, balance, JSON.stringify(metadata)],
        );
        await tx.query(
          "UPDATE usage_accounts SET purchased_credits=purchased_credits+$2, balance_credits=$3, updated_at=now() WHERE organization_id=$1",
          [organizationId, credits, balance],
        );
        return { duplicate: false, balance };
      });
    },

    account: (organizationId: string) => withTransaction(db, (tx) => syncAllowance(tx, organizationId)),

    history: async (organizationId: string, limit = 100) => {
      const { rows } = await db.query(
        `SELECT id,workspace_id,idempotency_key,category,credits,balance_after,description,metadata,created_at
         FROM usage_ledger WHERE organization_id=$1 ORDER BY created_at DESC LIMIT $2`,
        [organizationId, Math.min(limit, 500)],
      );
      return rows;
    },
  };
}
