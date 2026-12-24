import { observabilityOptions, registerObservability } from "@agentflow/observability";
import type { Pool } from "@agentflow/db";
import { createMembershipResolver, registerTenancy, type ResolveMembership, registerSecurityHeaders } from "@agentflow/tenancy";
import Fastify, { type FastifyInstance } from "fastify";
import type { Config } from "./config.js";
import { registerErrorHandling } from "./errors.js";
import { ToolsRepository } from "./modules/tools/tools.repository.js";
import { toolsRoutes } from "./modules/tools/tools.routes.js";

export type AppDeps = {
  config: Config;
  db: Pool;
  /** Defaults to asking the auth service; tests pass a fake. */
  resolveMembership?: ResolveMembership;
};

export function buildApp({
  config,
  db,
  resolveMembership = createMembershipResolver(config.AUTH_SERVICE_URL, config.INTERNAL_API_TOKEN),
}: AppDeps): FastifyInstance {
  const app = Fastify({
    ...observabilityOptions("tools", config.LOG_LEVEL),
    trustProxy: true,
    bodyLimit: 256 * 1024,
  });
  registerObservability(app);
  registerSecurityHeaders(app, { production: config.NODE_ENV === "production" });
  registerErrorHandling(app);
  registerTenancy(app, resolveMembership, config.INTERNAL_API_TOKEN);
  toolsRoutes(
    app,
    new ToolsRepository(db, config.TOOL_CREDENTIALS_KEY),
    config,
    resolveMembership,
  );
  app.get("/health", async (_request, reply) => {
    try {
      await db.query("SELECT 1");
      return { status: "ok", service: "tools", db: "ok" };
    } catch (error) {
      app.log.warn(error, "health check: database unreachable");
      return reply
        .code(503)
        .send({ status: "degraded", service: "tools", db: "unreachable" });
    }
  });
  return app;
}
