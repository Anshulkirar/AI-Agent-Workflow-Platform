import { observabilityOptions, registerObservability } from "@agentflow/observability";
import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type { Config } from "./config.js";
import { registerErrorHandling } from "./errors.js";
import { registerHealthRoutes } from "./plugins/health.js";
import { registerOriginCheck } from "./plugins/origin-check.js";
import { registerRateLimit } from "./plugins/rate-limit.js";
import { registerRequireSession } from "./plugins/require-session.js";
import { registerServiceProxy } from "./plugins/service-proxy.js";
import { registerMetrics } from "./plugins/metrics.js";
import { serviceRoutes, type ServiceRoute } from "./services.js";
import { registerSecurityHeaders } from "@agentflow/tenancy";

export type AppDeps = {
  config: Config;
  /** Shared rate-limit store; omit to count in memory (tests, single-process dev). */
  redis?: Redis;
  /** Defaults to the registry in services.ts; tests pass fakes. */
  services?: ServiceRoute[];
};

/**
 * The public entry point. It owns no data: it checks where requests come from, limits how often
 * they come, works out who is calling, and forwards each path prefix to the service that owns it.
 */
export function buildApp({
  config,
  redis,
  services = serviceRoutes(config),
}: AppDeps): FastifyInstance {
  const app = Fastify({
    ...observabilityOptions("api", config.LOG_LEVEL, { edge: true }),
    trustProxy: config.TRUST_PROXY,
  });

  registerObservability(app);
  registerErrorHandling(app);
  registerSecurityHeaders(app, { production: config.NODE_ENV === "production" });
  // Hand the id back so a user can quote it in a bug report and it matches the logs.
  app.addHook("onSend", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  // Order matters: hooks run in registration order, and routes registered after the rate-limit
  // plugin are the ones it applies to.
  app.register(cookie);
  registerOriginCheck(app, config.WEB_ORIGINS);
  registerRequireSession(app, config.AUTH_SERVICE_URL, config.INTERNAL_API_TOKEN);
  registerRateLimit(app, config, redis);
  registerMetrics(app, config.METRICS_TOKEN, redis);
  registerSecurityHeaders(app.metricsServer, { production: config.NODE_ENV === "production" });

  app.register(async (scope) => registerHealthRoutes(scope, services));
  for (const service of services)
    registerServiceProxy(app, service, config.UPSTREAM_TIMEOUT_MS);

  return app;
}
