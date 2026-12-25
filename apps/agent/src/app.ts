import { observabilityOptions, registerObservability } from "@agentflow/observability";
import type { Pool } from "@agentflow/db";
import {
  createEntitlementsResolver,
  createMembershipResolver,
  type ResolveEntitlements,
  registerTenancy,
  type ResolveMembership,
  registerSecurityHeaders,
} from "@agentflow/tenancy";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import type { Config } from "./config.js";
import { registerErrorHandling } from "./errors.js";
import { AgentsRepository } from "./modules/agents/agents.repository.js";
import { agentsRoutes } from "./modules/agents/agents.routes.js";
import { listAudit } from "./modules/audit/audit.js";
import { EvaluationsRepository } from "./modules/evaluations/evaluations.repository.js";
import { evaluationsRoutes } from "./modules/evaluations/evaluations.routes.js";
import { createRunsClient, type RunsClient } from "./modules/evaluations/runs-client.js";

export type AppDeps = {
  config: Config;
  db: Pool;
  /** Defaults to asking the auth service; tests pass a fake. */
  resolveMembership?: ResolveMembership;
  /** Defaults to asking the auth service; tests pass a fake. */
  resolveEntitlements?: ResolveEntitlements;
  /** Defaults to the execution service; tests pass a fake. */
  runs?: RunsClient;
};

export function buildApp({
  config,
  db,
  resolveMembership = createMembershipResolver(config.AUTH_SERVICE_URL, config.INTERNAL_API_TOKEN),
  resolveEntitlements = createEntitlementsResolver(config.AUTH_SERVICE_URL, config.INTERNAL_API_TOKEN),
  runs = createRunsClient(config.EXECUTION_SERVICE_URL),
}: AppDeps): FastifyInstance {
  const app = Fastify({
    ...observabilityOptions("agent", config.LOG_LEVEL),
    trustProxy: true,
    bodyLimit: 256 * 1024,
  });
  registerObservability(app);
  registerSecurityHeaders(app, { production: config.NODE_ENV === "production" });

  registerErrorHandling(app);
  registerTenancy(app, resolveMembership, config.INTERNAL_API_TOKEN);
  const repository = new AgentsRepository(db);
  agentsRoutes(app, repository, resolveEntitlements);
  evaluationsRoutes(app, new EvaluationsRepository(db, runs), repository);
  app.get("/agents/:id/audit", { config: { permission: "agents:read" } }, async (request) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    return listAudit(db, request.tenant, id);
  });
  // "Does this agent exist in this workspace?" POST, so that fetching a user-supplied URL can't reach it.
  app.post("/internal/agents/:id/lookup", async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const scope = z
      .object({ organizationId: z.uuid(), workspaceId: z.uuid() })
      .parse(request.body);
    const agent = await repository.find(scope, id);
    if (!agent)
      return reply
        .code(404)
        .send({ error: { code: "NOT_FOUND", message: "Agent not found." } });
    return { id, name: agent.name };
  });
  // What the worker needs to execute an agent: the current version snapshot, in this workspace only.
  app.post("/internal/agents/:id/definition", async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const scope = z
      .object({ organizationId: z.uuid(), workspaceId: z.uuid(), version: z.number().int().positive().optional() })
      .parse(request.body);
    const agent = await repository.find(scope, id);
    // A pinned run (an evaluation) gets that version's configuration instead of the current one.
    const pinned = agent && scope.version ? await repository.version(scope, id, scope.version) : null;
    if (!agent || (scope.version && !pinned))
      return reply
        .code(404)
        .send({ error: { code: "NOT_FOUND", message: "Agent not found." } });
    const { version, instructions, tools, knowledge, settings } = pinned ?? agent;
    return { id, version, instructions, tools, knowledge, settings };
  });
  app.get("/health", async (_request, reply) => {
    try {
      await db.query("SELECT 1");
      return { status: "ok", service: "agent", db: "ok" };
    } catch (error) {
      app.log.warn(error, "health check: database unreachable");
      return reply
        .code(503)
        .send({ status: "degraded", service: "agent", db: "unreachable" });
    }
  });
  return app;
}
