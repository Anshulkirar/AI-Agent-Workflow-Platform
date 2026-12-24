import type { Queryable } from "@agentflow/db";
import {
  can,
  type Invitation,
  type Membership,
  type Organization,
  type OrganizationMember,
  type OrgRole,
  type Workspace,
} from "@agentflow/types";

type WorkspaceRow = {
  id: string;
  organization_id: string;
  name: string;
  description: string;
  archived_at: Date | null;
  created_at: Date;
};
type InvitationRow = { id: string; email: string; role: Invitation["role"]; expires_at: Date; created_at: Date };

const WORKSPACE_COLUMNS = "id, organization_id, name, description, archived_at, created_at";
const INVITATION_COLUMNS = "id, email, role, expires_at, created_at";

const toWorkspace = (row: WorkspaceRow): Workspace => ({
  id: row.id,
  name: row.name,
  description: row.description,
  archivedAt: row.archived_at?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
});

const toInvitation = (row: InvitationRow): Invitation => ({
  id: row.id,
  email: row.email,
  role: row.role,
  expiresAt: row.expires_at.toISOString(),
  createdAt: row.created_at.toISOString(),
});

/**
 * The one question every other service asks. No ids → the user's oldest organization and its
 * oldest workspace. Ids that don't match a live membership → null.
 */
export async function resolveMembership(
  db: Queryable,
  userId: string,
  organizationId?: string,
  workspaceId?: string,
): Promise<Membership | null> {
  const { rows } = await db.query<{ organization_id: string; workspace_id: string; role: OrgRole }>(
    `SELECT m.organization_id, w.id AS workspace_id, m.role
     FROM memberships m
     JOIN workspaces w ON w.organization_id = m.organization_id AND w.archived_at IS NULL
     WHERE m.user_id = $1
       AND ($2::uuid IS NULL OR m.organization_id = $2)
       AND ($3::uuid IS NULL OR w.id = $3)
     ORDER BY m.created_at, m.organization_id, w.created_at, w.id
     LIMIT 1`,
    [userId, organizationId ?? null, workspaceId ?? null],
  );
  const row = rows[0];
  return row ? { organizationId: row.organization_id, workspaceId: row.workspace_id, role: row.role } : null;
}

// --- Organizations ---

export async function listOrganizations(db: Queryable, userId: string): Promise<Organization[]> {
  const organizations = await db.query<{
    id: string;
    name: string;
    slug: string;
    role: OrgRole;
    member_count: number;
    created_at: Date;
  }>(
    `SELECT o.id, o.name, o.slug, o.created_at, m.role,
            (SELECT count(*)::int FROM memberships x WHERE x.organization_id = o.id) AS member_count
     FROM memberships m JOIN organizations o ON o.id = m.organization_id
     WHERE m.user_id = $1
     ORDER BY m.created_at, o.id`,
    [userId],
  );
  const workspaces = await db.query<WorkspaceRow>(
    `SELECT ${WORKSPACE_COLUMNS} FROM workspaces WHERE organization_id = ANY($1) ORDER BY created_at, id`,
    [organizations.rows.map((row) => row.id)],
  );
  return organizations.rows.map((row) => {
    const manages = can(row.role, "workspaces:manage");
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      role: row.role,
      memberCount: row.member_count,
      createdAt: row.created_at.toISOString(),
      workspaces: workspaces.rows
        .filter((workspace) => workspace.organization_id === row.id && (manages || !workspace.archived_at))
        .map(toWorkspace),
    };
  });
}

/** Returns null if the slug is taken. */
export async function insertOrganization(db: Queryable, name: string, slug: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    "INSERT INTO organizations (name, slug) VALUES ($1, $2) ON CONFLICT (slug) DO NOTHING RETURNING id",
    [name, slug],
  );
  return rows[0]?.id ?? null;
}

export async function updateOrganization(db: Queryable, id: string, name?: string, slug?: string): Promise<void> {
  await db.query(
    "UPDATE organizations SET name = COALESCE($2, name), slug = COALESCE($3, slug), updated_at = now() WHERE id = $1",
    [id, name ?? null, slug ?? null],
  );
}

/** Serializes changes to one organization's members and workspaces until the transaction ends. */
export async function lockOrganization(db: Queryable, id: string): Promise<void> {
  await db.query("SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE", [id]);
}

// --- Memberships ---

export async function findRole(db: Queryable, organizationId: string, userId: string): Promise<OrgRole | null> {
  const { rows } = await db.query<{ role: OrgRole }>(
    "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
    [organizationId, userId],
  );
  return rows[0]?.role ?? null;
}

export async function countOwners(db: Queryable, organizationId: string): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM memberships WHERE organization_id = $1 AND role = 'owner'",
    [organizationId],
  );
  return rows[0]!.count;
}

export async function listMembers(db: Queryable, organizationId: string): Promise<OrganizationMember[]> {
  const { rows } = await db.query<{ id: string; name: string; email: string; role: OrgRole; created_at: Date }>(
    `SELECT u.id, u.name, u.email, m.role, m.created_at
     FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.organization_id = $1
     ORDER BY m.created_at, u.id`,
    [organizationId],
  );
  return rows.map((row) => ({
    userId: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    joinedAt: row.created_at.toISOString(),
  }));
}

export async function insertMembership(db: Queryable, organizationId: string, userId: string, role: OrgRole) {
  await db.query(
    "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [organizationId, userId, role],
  );
}

export async function updateRole(db: Queryable, organizationId: string, userId: string, role: OrgRole) {
  await db.query("UPDATE memberships SET role = $3 WHERE organization_id = $1 AND user_id = $2", [
    organizationId,
    userId,
    role,
  ]);
}

export async function deleteMembership(db: Queryable, organizationId: string, userId: string) {
  await db.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [organizationId, userId]);
}

// --- Workspaces ---

/** Returns null if this organization already has a workspace with that name. */
export async function insertWorkspace(
  db: Queryable,
  organizationId: string,
  name: string,
  description = "",
): Promise<Workspace | null> {
  const { rows } = await db.query<WorkspaceRow>(
    `INSERT INTO workspaces (organization_id, name, description) VALUES ($1, $2, $3)
     ON CONFLICT (organization_id, lower(name)) DO NOTHING RETURNING ${WORKSPACE_COLUMNS}`,
    [organizationId, name, description],
  );
  return rows[0] ? toWorkspace(rows[0]) : null;
}

export async function findWorkspace(db: Queryable, organizationId: string, id: string): Promise<Workspace | null> {
  const { rows } = await db.query<WorkspaceRow>(
    `SELECT ${WORKSPACE_COLUMNS} FROM workspaces WHERE organization_id = $1 AND id = $2`,
    [organizationId, id],
  );
  return rows[0] ? toWorkspace(rows[0]) : null;
}

export async function countActiveWorkspaces(db: Queryable, organizationId: string): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM workspaces WHERE organization_id = $1 AND archived_at IS NULL",
    [organizationId],
  );
  return rows[0]!.count;
}

export async function updateWorkspace(
  db: Queryable,
  id: string,
  patch: { name?: string; description?: string; archived?: boolean },
): Promise<Workspace> {
  const { rows } = await db.query<WorkspaceRow>(
    `UPDATE workspaces SET
       name = COALESCE($2, name),
       description = COALESCE($3, description),
       archived_at = CASE WHEN $4::boolean IS NULL THEN archived_at
                          WHEN $4 THEN COALESCE(archived_at, now()) END,
       updated_at = now()
     WHERE id = $1 RETURNING ${WORKSPACE_COLUMNS}`,
    [id, patch.name ?? null, patch.description ?? null, patch.archived ?? null],
  );
  return toWorkspace(rows[0]!);
}

// --- Invitations ---

export async function listInvitations(db: Queryable, organizationId: string): Promise<Invitation[]> {
  const { rows } = await db.query<InvitationRow>(
    `SELECT ${INVITATION_COLUMNS} FROM invitations WHERE organization_id = $1 ORDER BY created_at DESC`,
    [organizationId],
  );
  return rows.map(toInvitation);
}

export async function isMemberEmail(db: Queryable, organizationId: string, email: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.organization_id = $1 AND u.email = $2`,
    [organizationId, email],
  );
  return rows.length > 0;
}

/** Inviting the same address again replaces the old link. */
export async function upsertInvitation(
  db: Queryable,
  input: {
    organizationId: string;
    email: string;
    role: Invitation["role"];
    tokenHash: Buffer;
    invitedBy: string;
    ttlDays: number;
  },
): Promise<Invitation> {
  const { rows } = await db.query<InvitationRow>(
    `INSERT INTO invitations (organization_id, email, role, token_hash, invited_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6))
     ON CONFLICT (organization_id, email) DO UPDATE
       SET role = EXCLUDED.role, token_hash = EXCLUDED.token_hash, invited_by = EXCLUDED.invited_by,
           expires_at = EXCLUDED.expires_at, created_at = now()
     RETURNING ${INVITATION_COLUMNS}`,
    [input.organizationId, input.email, input.role, input.tokenHash, input.invitedBy, input.ttlDays],
  );
  return toInvitation(rows[0]!);
}

export async function deleteInvitation(db: Queryable, organizationId: string, id: string): Promise<boolean> {
  const { rowCount } = await db.query("DELETE FROM invitations WHERE organization_id = $1 AND id = $2", [
    organizationId,
    id,
  ]);
  return rowCount === 1;
}

/** Drops the invitations a person sent, so losing the right to invite also voids their open links. */
export async function deleteInvitationsBy(db: Queryable, organizationId: string, userId: string) {
  await db.query("DELETE FROM invitations WHERE organization_id = $1 AND invited_by = $2", [organizationId, userId]);
}

export async function findLiveInvitation(db: Queryable, tokenHash: Buffer) {
  const { rows } = await db.query<InvitationRow & { organization_name: string }>(
    `SELECT i.id, i.email, i.role, i.expires_at, i.created_at, o.name AS organization_name
     FROM invitations i JOIN organizations o ON o.id = i.organization_id
     WHERE i.token_hash = $1 AND i.expires_at > now()`,
    [tokenHash],
  );
  return rows[0] ?? null;
}

/** Members, plus invitations still holding a seat (other than one for `exceptEmail`). */
export async function countSeats(db: Queryable, organizationId: string, exceptEmail?: string) {
  const { rows } = await db.query<{ members: number; invited: number }>(
    `SELECT (SELECT count(*)::int FROM memberships WHERE organization_id = $1) AS members,
            (SELECT count(*)::int FROM invitations
             WHERE organization_id = $1 AND expires_at > now() AND email IS DISTINCT FROM $2) AS invited`,
    [organizationId, exceptEmail ?? null],
  );
  return rows[0]!;
}

export async function findInvitationOrganization(db: Queryable, tokenHash: Buffer): Promise<string | null> {
  const { rows } = await db.query<{ organization_id: string }>(
    "SELECT organization_id FROM invitations WHERE token_hash = $1",
    [tokenHash],
  );
  return rows[0]?.organization_id ?? null;
}

/** Single use: deleting and reading in one statement means two requests can't both accept it. */
export async function consumeInvitation(db: Queryable, tokenHash: Buffer, email: string) {
  const { rows } = await db.query<{ organization_id: string; role: Invitation["role"] }>(
    `DELETE FROM invitations WHERE token_hash = $1 AND email = $2 AND expires_at > now()
     RETURNING organization_id, role`,
    [tokenHash, email],
  );
  return rows[0] ?? null;
}
