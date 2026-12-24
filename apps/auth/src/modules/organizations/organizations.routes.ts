import type { PublicUser } from "@agentflow/types";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { unauthenticated } from "../../errors.js";
import type { AuthService } from "../auth/auth.service.js";
import { readSessionToken } from "../sessions/session-cookie.js";
import {
  changeRoleSchema,
  createOrganizationSchema,
  createWorkspaceSchema,
  invitationSchema,
  invitationTokenSchema,
  updateOrganizationSchema,
  updateWorkspaceSchema,
} from "./organizations.schemas.js";
import type { OrganizationsService } from "./organizations.service.js";

type Options = { auth: AuthService; organizations: OrganizationsService };

const orgParams = z.object({ orgId: z.uuid() });
const memberParams = orgParams.extend({ userId: z.uuid() });
const workspaceParams = orgParams.extend({ workspaceId: z.uuid() });
const invitationParams = orgParams.extend({ invitationId: z.uuid() });

const limit = (max: number) => ({ config: { rateLimit: { max, timeWindow: "1 hour" } } });

/**
 * Public API for organizations, members, workspaces and invitations. Auth owns the sessions,
 * so it reads the cookie itself; the caller's role is looked up per organization in the service.
 */
export const organizationRoutes: FastifyPluginAsync<Options> = async (app, { auth, organizations }) => {
  const users = new WeakMap<FastifyRequest, PublicUser>();
  app.addHook("onRequest", async (request) => {
    const current = await auth.authenticate(readSessionToken(request));
    if (!current) throw unauthenticated();
    users.set(request, current.user);
  });
  const userOf = (request: FastifyRequest) => users.get(request)!;

  app.get("/organizations", async (request) => organizations.list(userOf(request).id));
  app.post("/organizations", limit(20), async (request, reply) => {
    const input = createOrganizationSchema.parse(request.body);
    return reply.code(201).send(await organizations.create(userOf(request).id, input));
  });
  app.patch("/organizations/:orgId", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return organizations.update(userOf(request).id, orgId, updateOrganizationSchema.parse(request.body));
  });

  app.get("/organizations/:orgId/members", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return organizations.members(userOf(request).id, orgId);
  });
  app.patch("/organizations/:orgId/members/:userId", async (request, reply) => {
    const { orgId, userId } = memberParams.parse(request.params);
    const { role } = changeRoleSchema.parse(request.body);
    await organizations.changeRole(userOf(request).id, orgId, userId, role);
    return reply.code(204).send();
  });
  app.delete("/organizations/:orgId/members/:userId", async (request, reply) => {
    const { orgId, userId } = memberParams.parse(request.params);
    await organizations.removeMember(userOf(request).id, orgId, userId);
    return reply.code(204).send();
  });

  app.post("/organizations/:orgId/workspaces", limit(50), async (request, reply) => {
    const { orgId } = orgParams.parse(request.params);
    const input = createWorkspaceSchema.parse(request.body);
    return reply.code(201).send(await organizations.createWorkspace(userOf(request).id, orgId, input));
  });
  app.patch("/organizations/:orgId/workspaces/:workspaceId", async (request) => {
    const { orgId, workspaceId } = workspaceParams.parse(request.params);
    const input = updateWorkspaceSchema.parse(request.body);
    return organizations.updateWorkspace(userOf(request).id, orgId, workspaceId, input);
  });

  app.get("/organizations/:orgId/invitations", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return organizations.invitations(userOf(request).id, orgId);
  });
  app.post("/organizations/:orgId/invitations", limit(100), async (request, reply) => {
    const { orgId } = orgParams.parse(request.params);
    const input = invitationSchema.parse(request.body);
    return reply.code(201).send(await organizations.invite(userOf(request).id, orgId, input));
  });
  app.delete("/organizations/:orgId/invitations/:invitationId", async (request, reply) => {
    const { orgId, invitationId } = invitationParams.parse(request.params);
    await organizations.revokeInvitation(userOf(request).id, orgId, invitationId);
    return reply.code(204).send();
  });

  // The token travels in the body so it never lands in request logs.
  app.post("/invitations/lookup", async (request) =>
    organizations.previewInvitation(invitationTokenSchema.parse(request.body).token),
  );
  app.post("/invitations/accept", async (request) =>
    organizations.acceptInvitation(userOf(request), invitationTokenSchema.parse(request.body).token),
  );
};
