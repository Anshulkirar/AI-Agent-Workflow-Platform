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
import type { Config } from "./config.js";
import { registerErrorHandling } from "./errors.js";
import { WorkflowsRepository } from "./modules/workflows/workflows.repository.js";
import { workflowsRoutes } from "./modules/workflows/workflows.routes.js";

export type AppDeps = {
  config: Config;
  db: Pool;
  /** Defaults to asking the auth service; tests pass a fake. */
  resolveMembership?: ResolveMembership;
  /** Defaults to asking the auth service; tests pass a fake. */
  resolveEntitlements?: ResolveEntitlements;
};
export function buildApp({
  config,
  db,
  resolveMembership = createMembershipResolver(config.AUTH_SERVICE_URL, config.INTERNAL_API_TOKEN),
  resolveEntitlements = createEntitlementsResolver(config.AUTH_SERVICE_URL, config.INTERNAL_API_TOKEN),
}: AppDeps): FastifyInstance {
  const app = Fastify({
    ...observabilityOptions("workflow", config.LOG_LEVEL),
    trustProxy: true,
    bodyLimit: 256 * 1024,
  });
  registerObservability(app);
  registerSecurityHeaders(app, { production: config.NODE_ENV === "production" });
  registerErrorHandling(app);
  registerTenancy(app, resolveMembership, config.INTERNAL_API_TOKEN);
  const repository = new WorkflowsRepository(db);
  workflowsRoutes(app, repository, resolveEntitlements);
  app.get("/health", async (_request, reply) => {
    try {
      await db.query("SELECT 1");
      return { status: "ok", service: "workflow", db: "ok" };
    } catch (error) {
      app.log.warn(error, "health check: database unreachable");
      return reply
        .code(503)
        .send({ status: "degraded", service: "workflow", db: "unreachable" });
    }
  });
  return app;
}
