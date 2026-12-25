import { observabilityOptions, registerObservability } from "@agentflow/observability";
import type { Pool } from "@agentflow/db";
import { createMembershipResolver, registerTenancy, type ResolveMembership, registerSecurityHeaders } from "@agentflow/tenancy";
import Fastify, { type FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type { Config } from "./config.js";
import { registerErrorHandling } from "./errors.js";
import { ApprovalsRepository } from "./modules/approvals/approvals.repository.js";
import { approvalsRoutes } from "./modules/approvals/approvals.routes.js";
import { RunsRepository } from "./modules/runs/runs.repository.js";
import { runsRoutes } from "./modules/runs/runs.routes.js";

export type AppDeps = {
  config: Config;
  db: Pool;
  redis: Redis;
  /** Defaults to asking the auth service; tests pass a fake. */
  resolveMembership?: ResolveMembership;
};

export function buildApp({
  config,
  db,
  redis,
  resolveMembership = createMembershipResolver(config.AUTH_SERVICE_URL, config.INTERNAL_API_TOKEN),
}: AppDeps): FastifyInstance {
  const app = Fastify({
    ...observabilityOptions("execution", config.LOG_LEVEL),
    trustProxy: true,
    bodyLimit: 256 * 1024,
  });
  registerObservability(app);
  registerSecurityHeaders(app, { production: config.NODE_ENV === "production" });

  registerErrorHandling(app);
  registerTenancy(app, resolveMembership, config.INTERNAL_API_TOKEN);
  const runs = new RunsRepository(db);
  runsRoutes(app, runs, redis, config);
  approvalsRoutes(app, new ApprovalsRepository(db), runs, redis);

  app.get("/health", async (_request, reply) => {
    try {
      await Promise.all([db.query("SELECT 1"), redis.ping()]);
      return { status: "ok", service: "execution", db: "ok", redis: "ok" };
    } catch (error) {
      app.log.warn(error, "health check dependencies unreachable");
      return reply.code(503).send({
        status: "degraded",
        service: "execution",
        db: "unreachable",
      });
    }
  });

  return app;
}
