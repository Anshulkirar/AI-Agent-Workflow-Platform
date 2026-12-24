import { randomBytes } from "node:crypto";
import { withTransaction, type Pool, type Queryable } from "@agentflow/db";
import {
  can,
  canAssignRole,
  type CreatedInvitation,
  type InvitationPreview,
  type OrgRole,
  type Permission,
  type PublicUser,
} from "@agentflow/types";
import { limitOf, planLimitMessage } from "@agentflow/tenancy";
import type { z } from "zod";
import { AppError } from "../../errors.js";
import { generateSessionToken, hashSessionToken, isWellFormedToken } from "../../lib/tokens.js";
import * as repository from "./organizations.repository.js";
import type {
  createOrganizationSchema,
  createWorkspaceSchema,
  invitationSchema,
  updateOrganizationSchema,
  updateWorkspaceSchema,
} from "./organizations.schemas.js";
import { enqueue } from "../notifications/notifications.repository.js";
import { effectivePlan } from "../subscriptions/allowance.js";

const INVITATION_TTL_DAYS = 7;
const DEFAULT_WORKSPACE_NAME = "General";

const notFound = (what: string) => new AppError(404, "NOT_FOUND", `${what} not found.`);
const forbidden = (message = "You do not have permission to do that.") => new AppError(403, "FORBIDDEN", message);
const conflict = (message: string, field?: string) =>
  new AppError(409, "CONFLICT", message, field ? [{ field, message }] : undefined);
const invalidInvitation = () => new AppError(404, "NOT_FOUND", "This invitation is invalid or has expired.");
const isUniqueViolation = (error: unknown) => (error as { code?: string }).code === "23505";

function slugFor(name: string) {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  return `${base || "org"}-${randomBytes(3).toString("hex")}`;
}

/** An organization is never left without a workspace or an owner: all three rows commit together. */
export async function createOrganizationFor(tx: Queryable, userId: string, name: string, slug?: string) {
  const id = await repository.insertOrganization(tx, name, slug ?? slugFor(name));
  if (!id) throw conflict("That URL name is already taken.", "slug");
  await repository.insertWorkspace(tx, id, DEFAULT_WORKSPACE_NAME);
  await repository.insertMembership(tx, id, userId, "owner");
  await tx.query(
    `INSERT INTO organization_subscriptions (organization_id, plan_code)
     VALUES ($1, 'free') ON CONFLICT (organization_id) DO NOTHING`,
    [id],
  );
  return id;
}

export function createOrganizationsService(db: Pool) {
  /**
   * Non-members get 404, not 403: whether an organization exists is itself private.
   * Members whose role lacks the permission get 403.
   */
  async function requirePermission(tx: Queryable, organizationId: string, userId: string, permission: Permission) {
    const role = await repository.findRole(tx, organizationId, userId);
    if (!role) throw notFound("Organization");
    if (!can(role, permission)) throw forbidden();
    return role;
  }

  /** Runs a change with the organization locked, so role checks can't race each other. */
  function locked<T>(organizationId: string, work: (tx: Queryable) => Promise<T>) {
    return withTransaction(db, async (tx) => {
      await repository.lockOrganization(tx, organizationId);
      return work(tx);
    });
  }

  async function assertAnotherOwner(tx: Queryable, organizationId: string) {
    if ((await repository.countOwners(tx, organizationId)) <= 1) {
      throw conflict("An organization needs at least one owner. Make someone else an owner first.");
    }
  }

  /** Call with the organization locked. */
  async function assertSeat(tx: Queryable, organizationId: string, taken: number) {
    const plan = (await effectivePlan(tx, organizationId))!;
    const info = { planCode: plan.code, planName: plan.name, entitlements: plan.entitlements };
    const max = limitOf(info, "team_members");
    if (taken >= max) {
      throw new AppError(402, "PLAN_LIMIT_REACHED", planLimitMessage(info, `${max} team members, including open invitations`));
    }
  }

  async function findOwn(userId: string, organizationId: string) {
    const organizations = await repository.listOrganizations(db, userId);
    return organizations.find((organization) => organization.id === organizationId)!;
  }

  async function previewInvitation(token: string): Promise<InvitationPreview> {
    const row = isWellFormedToken(token) ? await repository.findLiveInvitation(db, hashSessionToken(token)) : null;
    if (!row) throw invalidInvitation();
    return {
      organizationName: row.organization_name,
      email: row.email,
      role: row.role,
      expiresAt: row.expires_at.toISOString(),
    };
  }

  return {
    resolveMembership: (userId: string, organizationId?: string, workspaceId?: string) =>
      repository.resolveMembership(db, userId, organizationId, workspaceId),

    list: (userId: string) => repository.listOrganizations(db, userId),

    async create(userId: string, input: z.output<typeof createOrganizationSchema>) {
      const id = await withTransaction(db, (tx) => createOrganizationFor(tx, userId, input.name, input.slug));
      return findOwn(userId, id);
    },

    async update(userId: string, organizationId: string, input: z.output<typeof updateOrganizationSchema>) {
      await requirePermission(db, organizationId, userId, "organization:update");
      try {
        await repository.updateOrganization(db, organizationId, input.name, input.slug);
      } catch (error) {
        if (isUniqueViolation(error)) throw conflict("That URL name is already taken.", "slug");
        throw error;
      }
      return findOwn(userId, organizationId);
    },

    // --- Members ---

    async members(userId: string, organizationId: string) {
      await requirePermission(db, organizationId, userId, "organization:read");
      return repository.listMembers(db, organizationId);
    },

    changeRole(actorId: string, organizationId: string, targetId: string, role: OrgRole) {
      return locked(organizationId, async (tx) => {
        const actorRole = await requirePermission(tx, organizationId, actorId, "members:manage");
        const current = await repository.findRole(tx, organizationId, targetId);
        if (!current) throw notFound("Member");
        if (!canAssignRole(actorRole, current, role)) {
          throw forbidden("Only an owner can grant or change the owner role.");
        }
        if (current === "owner" && role !== "owner") await assertAnotherOwner(tx, organizationId);
        await repository.updateRole(tx, organizationId, targetId, role);
        if (!can(role, "invitations:manage")) await repository.deleteInvitationsBy(tx, organizationId, targetId);
      });
    },

    /** Removing yourself is "leave", which any role may do. */
    removeMember(actorId: string, organizationId: string, targetId: string) {
      return locked(organizationId, async (tx) => {
        const leaving = actorId === targetId;
        const permission = leaving ? "organization:read" : "members:manage";
        const actorRole = await requirePermission(tx, organizationId, actorId, permission);
        const current = await repository.findRole(tx, organizationId, targetId);
        if (!current) throw notFound("Member");
        if (current === "owner") {
          if (!can(actorRole, "owners:manage")) throw forbidden("Only an owner can remove an owner.");
          await assertAnotherOwner(tx, organizationId);
        }
        await repository.deleteInvitationsBy(tx, organizationId, targetId);
        await repository.deleteMembership(tx, organizationId, targetId);
      });
    },

    // --- Workspaces ---

    async createWorkspace(userId: string, organizationId: string, input: z.output<typeof createWorkspaceSchema>) {
      await requirePermission(db, organizationId, userId, "workspaces:manage");
      const workspace = await repository.insertWorkspace(db, organizationId, input.name, input.description);
      if (!workspace) throw conflict("A workspace with that name already exists.", "name");
      return workspace;
    },

    updateWorkspace(
      userId: string,
      organizationId: string,
      workspaceId: string,
      input: z.output<typeof updateWorkspaceSchema>,
    ) {
      return locked(organizationId, async (tx) => {
        await requirePermission(tx, organizationId, userId, "workspaces:manage");
        const current = await repository.findWorkspace(tx, organizationId, workspaceId);
        if (!current) throw notFound("Workspace");
        if (input.archived && !current.archivedAt && (await repository.countActiveWorkspaces(tx, organizationId)) <= 1) {
          throw conflict("An organization needs at least one active workspace.");
        }
        try {
          return await repository.updateWorkspace(tx, workspaceId, input);
        } catch (error) {
          if (isUniqueViolation(error)) throw conflict("A workspace with that name already exists.", "name");
          throw error;
        }
      });
    },

    // --- Invitations ---

    async invitations(userId: string, organizationId: string) {
      await requirePermission(db, organizationId, userId, "invitations:manage");
      return repository.listInvitations(db, organizationId);
    },

    invite(userId: string, organizationId: string, input: z.output<typeof invitationSchema>): Promise<CreatedInvitation> {
      return locked(organizationId, async (tx) => {
        await requirePermission(tx, organizationId, userId, "invitations:manage");
        if (await repository.isMemberEmail(tx, organizationId, input.email)) {
          throw conflict("That person is already a member.", "email");
        }
        const seats = await repository.countSeats(tx, organizationId, input.email);
        await assertSeat(tx, organizationId, seats.members + seats.invited);
        const token = generateSessionToken();
        const invitation = await repository.upsertInvitation(tx, {
          organizationId,
          email: input.email,
          role: input.role,
          tokenHash: hashSessionToken(token),
          invitedBy: userId,
          ttlDays: INVITATION_TTL_DAYS,
        });
        const org = await tx.query<{ name: string }>("SELECT name FROM organizations WHERE id=$1", [organizationId]);
        await enqueue(tx, {
          dedupeKey: `invitation:${organizationId}:${input.email}:${invitation.id}`,
          recipientEmail: input.email,
          template: "organization_invitation",
          subject: `Invitation to join ${org.rows[0]?.name ?? "AgentFlow"}`,
          variables: { organization: org.rows[0]?.name ?? "AgentFlow", role: input.role, inviteToken: token },
        });
        return { ...invitation, token };
      });
    },

    async revokeInvitation(userId: string, organizationId: string, invitationId: string) {
      await requirePermission(db, organizationId, userId, "invitations:manage");
      if (!(await repository.deleteInvitation(db, organizationId, invitationId))) throw notFound("Invitation");
    },

    previewInvitation,

    /** The link alone is not enough: the signed-in account must own the invited address. */
    async acceptInvitation(user: PublicUser, token: string) {
      const preview = await previewInvitation(token);
      if (preview.email !== user.email) {
        throw forbidden(`This invitation was sent to ${preview.email}. Sign in with that account to accept it.`);
      }
      const organizationId = await repository.findInvitationOrganization(db, hashSessionToken(token));
      if (!organizationId) throw invalidInvitation();
      return locked(organizationId, async (tx) => {
        const invitation = await repository.consumeInvitation(tx, hashSessionToken(token), user.email);
        if (!invitation) throw invalidInvitation();
        // Checked again here: the plan may have shrunk since the invitation was sent. Refusing
        // rolls the whole transaction back, so the link still works after an upgrade.
        if (!(await repository.findRole(tx, organizationId, user.id))) {
          await assertSeat(tx, organizationId, (await repository.countSeats(tx, organizationId)).members);
        }
        await repository.insertMembership(tx, invitation.organization_id, user.id, invitation.role);
        return { organizationId: invitation.organization_id };
      });
    },
  };
}

export type OrganizationsService = ReturnType<typeof createOrganizationsService>;
