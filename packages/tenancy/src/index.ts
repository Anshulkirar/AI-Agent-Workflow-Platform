// Tenant isolation, shared by every service that stores tenant data.
//
// The gateway proves WHO is calling (x-user-id). The client says WHERE it wants to act
// (x-organization-id / x-workspace-id). Only the auth service can say whether that user is a
// member there, so each service asks it before touching a row. Nothing is cached: removing a
// member takes effect on their very next request, including for work already queued.
import {
  can,
  ORGANIZATION_HEADER,
  WORKSPACE_HEADER,
  type ErrorCode,
  type Membership,
  type Permission,
  type TenantContext,
  type TenantScope,
} from "@agentflow/types";
import type { FastifyInstance, FastifyReply } from "fastify";
import { internalHeaders, registerInternalAuth } from "./internal.js";

export * from "./internal.js";
export * from "./entitlements.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set on every route except /health and /internal/*. */
    tenant: TenantContext;
  }
  interface FastifyContextConfig {
    /** Required on every route except /health and /internal/*; the app won't start without it. */
    permission?: Permission;
  }
}

/** Resolves to null when the user is not a member; rejects if membership can't be checked. */
export type ResolveMembership = (
  userId: string,
  requested: Partial<TenantScope>,
  requestId?: string,
) => Promise<Membership | null>;

export function createMembershipResolver(authServiceUrl: string, internalToken: string): ResolveMembership {
  const url = new URL("/internal/memberships/resolve", authServiceUrl);
  return async (userId, requested, requestId) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...internalHeaders(internalToken), ...(requestId && { "x-request-id": requestId }) },
      body: JSON.stringify({ userId, ...requested }),
      signal: AbortSignal.timeout(3_000),
    });
    if (response.status === 403) return null;
    if (!response.ok) throw new Error(`Membership check failed with status ${response.status}`);
    return (await response.json()) as Membership;
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deny(reply: FastifyReply, status: number, code: ErrorCode, message: string) {
  return reply.code(status).send({ error: { code, message } });
}

const isPublicRoute = (url: string) => url !== "/health" && !url.startsWith("/internal/");

/**
 * Puts `request.tenant` on every public route, or answers 400/401/403/503, and requires the internal
 * token on /internal/* routes. Call before adding routes.
 */
export function registerTenancy(app: FastifyInstance, resolveMembership: ResolveMembership, internalToken: string) {
  registerInternalAuth(app, internalToken);
  app.decorateRequest("tenant");

  // Deny by default: a route someone forgot to protect stops the service from starting.
  app.addHook("onRoute", (route) => {
    if (isPublicRoute(route.url) && !route.config?.permission) {
      throw new Error(`Route ${String(route.method)} ${route.url} declares no permission.`);
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    const route = request.routeOptions.url;
    // Unmatched URLs fall through to the 404 handler; /internal/* is guarded by registerInternalAuth.
    if (!route || !isPublicRoute(route)) return;

    const header = (name: string) => {
      const value = request.headers[name];
      return (Array.isArray(value) ? value[0] : value) || undefined;
    };
    const userId = header("x-user-id");
    if (!userId || !UUID.test(userId)) {
      return deny(reply, 401, "UNAUTHENTICATED", "A valid authenticated user identity is required.");
    }
    const organizationId = header(ORGANIZATION_HEADER);
    const workspaceId = header(WORKSPACE_HEADER);
    if ([organizationId, workspaceId].some((id) => id !== undefined && !UUID.test(id))) {
      return deny(reply, 400, "BAD_REQUEST", "Organization and workspace ids must be UUIDs.");
    }

    let membership: Membership | null;
    try {
      membership = await resolveMembership(userId, { organizationId, workspaceId }, request.id);
    } catch (error) {
      // Fail closed: if membership can't be checked, nothing is served.
      request.log.error(error, "membership check unavailable");
      return deny(reply, 503, "SERVICE_UNAVAILABLE", "Service temporarily unavailable.");
    }
    if (!membership) return deny(reply, 403, "FORBIDDEN", "You do not have access to this workspace.");

    const { permission } = request.routeOptions.config;
    if (!permission || !can(membership.role, permission)) {
      return deny(reply, 403, "FORBIDDEN", `Your role (${membership.role}) does not allow this action.`);
    }
    request.tenant = { ...membership, userId };
  });
}

/** Headers for a service-to-service call made on behalf of a tenant. */
export function tenantHeaders(tenant: TenantScope & { userId: string }): Record<string, string> {
  return {
    "x-user-id": tenant.userId,
    [ORGANIZATION_HEADER]: tenant.organizationId,
    [WORKSPACE_HEADER]: tenant.workspaceId,
  };
}
export { registerSecurityHeaders } from "./security-headers.js";
