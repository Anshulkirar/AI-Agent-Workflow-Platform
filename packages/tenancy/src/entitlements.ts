// Plan limits. They live in auth's subscription_plans.entitlements; the service that owns a
// resource asks for them, then counts and inserts under a lock in its own database.
import type { Pool, PoolClient } from "@agentflow/db";
import { internalHeaders } from "./internal.js";

export type PlanEntitlements = {
  planCode: string;
  planName: string;
  entitlements: Record<string, number>;
};

export type ResolveEntitlements = (organizationId: string, requestId?: string) => Promise<PlanEntitlements>;

export function createEntitlementsResolver(authServiceUrl: string, internalToken: string): ResolveEntitlements {
  return async (organizationId, requestId) => {
    const url = new URL(`/internal/entitlements/${organizationId}`, authServiceUrl);
    const response = await fetch(url, {
      headers: { ...internalHeaders(internalToken), ...(requestId && { "x-request-id": requestId }) },
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error(`Entitlement lookup failed with status ${response.status}`);
    return (await response.json()) as PlanEntitlements;
  };
}

/** A plan's limit; -1 means unlimited. A plan that doesn't state one is an error, not "no limit". */
export function limitOf(plan: PlanEntitlements, key: "agents" | "workflows" | "team_members" | "knowledge_gb"): number {
  const value = plan.entitlements[key];
  if (typeof value !== "number") throw new Error(`Plan ${plan.planCode} has no "${key}" entitlement.`);
  return value < 0 ? Infinity : value;
}

export const storageLimitBytes = (plan: PlanEntitlements) => limitOf(plan, "knowledge_gb") * 1024 ** 3;

export const planLimitMessage = (plan: PlanEntitlements, allowance: string) =>
  `Your ${plan.planName} plan allows ${allowance}. Upgrade your plan to add more.`;

export const storageLimitMessage = (plan: PlanEntitlements) =>
  planLimitMessage(plan, `${limitOf(plan, "knowledge_gb")} GB of knowledge storage per workspace`);

/** Held until the transaction ends, so two requests can't both count the same free slot. */
export async function lockQuota(client: PoolClient, key: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
}

/** Bytes a workspace's knowledge sources take. Call inside a transaction: takes the storage lock. */
export async function lockStorageUsage(client: PoolClient, workspaceId: string, excludeSourceId?: string) {
  await lockQuota(client, `knowledge:${workspaceId}`);
  const { rows } = await client.query<{ bytes: string }>(
    `SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM knowledge_sources
     WHERE workspace_id = $1 AND ($2::uuid IS NULL OR id <> $2)`,
    [workspaceId, excludeSourceId ?? null],
  );
  return Number(rows[0]!.bytes);
}

/**
 * A URL's size is only known once it has been fetched. Records it if it fits; false means it
 * doesn't, and nothing changes.
 */
export async function recordUrlSize(
  db: Pool,
  source: { id: string; workspaceId: string; bytes: number; maxBytes: number },
): Promise<boolean> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const others = await lockStorageUsage(client, source.workspaceId, source.id);
    const fits = others + source.bytes <= source.maxBytes;
    if (fits) await client.query("UPDATE knowledge_sources SET size_bytes = $2 WHERE id = $1", [source.id, source.bytes]);
    await client.query("COMMIT");
    return fits;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
