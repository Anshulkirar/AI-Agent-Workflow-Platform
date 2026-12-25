import type { Queryable } from "@agentflow/db";
import type { ApiKey, ApiKeyVerification, ApiScope, TenantScope } from "@agentflow/types";

type Row = {
  id: string;
  name: string;
  prefix: string;
  last4: string;
  scopes: ApiScope[];
  created_by: string;
  created_by_name: string;
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  requests_30d: string;
};

// Columns are listed by name so `key_hash` can never end up in a response.
const SELECT_KEYS = `
  SELECT k.id, k.name, k.prefix, k.last4, k.scopes, k.created_by, u.name AS created_by_name,
         k.created_at, k.expires_at, k.revoked_at, k.last_used_at,
         COALESCE((SELECT SUM(requests) FROM api_key_usage
                   WHERE api_key_id = k.id AND day > (now() AT TIME ZONE 'utc')::date - 30), 0) AS requests_30d
  FROM api_keys k JOIN users u ON u.id = k.created_by`;

const toApiKey = (row: Row): ApiKey => ({
  id: row.id,
  name: row.name,
  prefix: row.prefix,
  last4: row.last4,
  scopes: row.scopes,
  createdBy: { id: row.created_by, name: row.created_by_name },
  createdAt: row.created_at.toISOString(),
  expiresAt: row.expires_at?.toISOString() ?? null,
  revokedAt: row.revoked_at?.toISOString() ?? null,
  lastUsedAt: row.last_used_at?.toISOString() ?? null,
  requests30d: Number(row.requests_30d),
});

export async function list(db: Queryable, scope: TenantScope) {
  const { rows } = await db.query<Row>(
    `${SELECT_KEYS} WHERE k.organization_id = $1 AND k.workspace_id = $2 ORDER BY k.created_at DESC LIMIT 200`,
    [scope.organizationId, scope.workspaceId],
  );
  return rows.map(toApiKey);
}

export async function find(db: Queryable, id: string) {
  const { rows } = await db.query<Row>(`${SELECT_KEYS} WHERE k.id = $1`, [id]);
  return rows[0] ? toApiKey(rows[0]) : null;
}

export async function countActive(db: Queryable, workspaceId: string) {
  const { rows } = await db.query<{ count: string }>(
    `SELECT count(*) AS count FROM api_keys
     WHERE workspace_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
    [workspaceId],
  );
  return Number(rows[0]!.count);
}

export async function insert(
  db: Queryable,
  key: TenantScope & {
    createdBy: string;
    name: string;
    hash: Buffer;
    prefix: string;
    last4: string;
    scopes: ApiScope[];
    expiresInDays: number | null;
  },
) {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO api_keys (organization_id, workspace_id, created_by, name, key_hash, prefix, last4, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(days => $9))
     RETURNING id`,
    [key.organizationId, key.workspaceId, key.createdBy, key.name, key.hash, key.prefix, key.last4, key.scopes, key.expiresInDays],
  );
  return rows[0]!.id;
}

/** True if the key exists in this workspace; revoking twice keeps the first timestamp. */
export async function revoke(db: Queryable, scope: TenantScope, id: string) {
  const { rowCount } = await db.query(
    `UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now())
     WHERE id = $1 AND organization_id = $2 AND workspace_id = $3`,
    [id, scope.organizationId, scope.workspaceId],
  );
  return rowCount === 1;
}

/**
 * Looks a live key up by its hash and records the use, in one statement. "Live" includes its creator:
 * not suspended, still a member, and the workspace not archived.
 */
export async function authenticate(db: Queryable, hash: Buffer): Promise<ApiKeyVerification | null> {
  const { rows } = await db.query<{
    id: string;
    created_by: string;
    organization_id: string;
    workspace_id: string;
    scopes: ApiScope[];
  }>(
    `WITH used AS (
       UPDATE api_keys k SET last_used_at = now()
       FROM users u, memberships m, workspaces w
       WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())
         AND u.id = k.created_by AND u.suspended_at IS NULL
         AND m.organization_id = k.organization_id AND m.user_id = k.created_by
         AND w.id = k.workspace_id AND w.organization_id = k.organization_id AND w.archived_at IS NULL
       RETURNING k.id, k.created_by, k.organization_id, k.workspace_id, k.scopes
     ), counted AS (
       INSERT INTO api_key_usage (api_key_id, day, requests)
       SELECT id, (now() AT TIME ZONE 'utc')::date, 1 FROM used
       ON CONFLICT (api_key_id, day) DO UPDATE SET requests = api_key_usage.requests + 1
     )
     SELECT * FROM used`,
    [hash],
  );
  const row = rows[0];
  return row
    ? {
        keyId: row.id,
        userId: row.created_by,
        organizationId: row.organization_id,
        workspaceId: row.workspace_id,
        scopes: row.scopes,
      }
    : null;
}
