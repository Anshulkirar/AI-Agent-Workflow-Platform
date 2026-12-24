import { observabilityOptions, registerObservability } from "@agentflow/observability";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import type { Pool } from "@agentflow/db";
import { registerInternalAuth, registerSecurityHeaders } from "@agentflow/tenancy";
import Fastify, { type FastifyInstance } from "fastify";
import type { Config } from "./config.js";
import { AppError, registerErrorHandling } from "./errors.js";
import { getDummyHash } from "./lib/password.js";
import { authRoutes } from "./modules/auth/auth.routes.js";
import { createAuthService } from "./modules/auth/auth.service.js";
import { passwordResetRoutes } from "./modules/password-reset/password-reset.routes.js";
import { createPasswordResetService } from "./modules/password-reset/password-reset.service.js";
import { twoFactorRoutes } from "./modules/two-factor/two-factor.routes.js";
import { internalRoutes } from "./modules/internal/internal.routes.js";
import { organizationRoutes } from "./modules/organizations/organizations.routes.js";
import { createOrganizationsService } from "./modules/organizations/organizations.service.js";
import { planRoutes, subscriptionRoutes } from "./modules/subscriptions/subscriptions.routes.js";
import { createSubscriptionsService } from "./modules/subscriptions/subscriptions.service.js";
import { paymentWebhookRoutes } from "./modules/subscriptions/payment-webhooks.routes.js";
import { createMeteringService } from "./modules/subscriptions/metering.service.js";
import { platformRoutes } from "./modules/platform/platform.routes.js";

export type AppDeps = {
  config: Config;
  db: Pool;
};

/** Builds the app without listening, so tests can drive it with `app.inject()`. */
export function buildApp({ config, db }: AppDeps): FastifyInstance {
  const app = Fastify({
    ...observabilityOptions("auth", config.LOG_LEVEL),
    // Only the gateway can reach this service, so its X-Forwarded-For header carries the real client IP
    // and its x-request-id and traceparent identify the request in both services' logs.
    trustProxy: true,
    // Payments webhooks and auth payloads are both handled by this service.
    bodyLimit: 256 * 1024,
  });
  registerObservability(app);
  registerSecurityHeaders(app, { production: config.NODE_ENV === "production" });

  registerErrorHandling(app);
  registerInternalAuth(app, config.INTERNAL_API_TOKEN);
  app.register(cookie);
  // Off by default; routes opt in with `config.rateLimit`.
  app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_request, context) =>
      new AppError(429, "RATE_LIMITED", `Too many attempts. Try again in ${context.after}.`),
  });

  const auth = createAuthService(db, config);
  app.register(authRoutes, { prefix: "/auth", auth, config });
  const passwordReset = createPasswordResetService(db, config);
  app.register(passwordResetRoutes, { prefix: "/auth/password-reset", passwordReset, config });
  app.register(twoFactorRoutes, { prefix: "/auth/2fa", auth, twoFactor: auth.twoFactor, config });
  const organizations = createOrganizationsService(db);
  app.register(organizationRoutes, { auth, organizations });
  const subscriptions = createSubscriptionsService(db, config);
  const metering = createMeteringService(db);
  app.register(planRoutes, { subscriptions });
  app.register(subscriptionRoutes, { auth, subscriptions, metering, db });
  app.register(paymentWebhookRoutes, { prefix: "/subscriptions/webhooks", db, config });
  app.register(internalRoutes, { prefix: "/internal", auth, organizations, metering, passwordReset, db });
  app.register(platformRoutes, { db, auth, config });

  app.get("/health", async (_request, reply) => {
    try {
      await db.query("SELECT 1");
      return { status: "ok", service: "auth", db: "ok" };
    } catch (error) {
      app.log.warn(error, "health check: database unreachable");
      return reply.code(503).send({ status: "degraded", service: "auth", db: "unreachable" });
    }
  });

  // Compute the timing-safety hash up front instead of on the first unknown-email login.
  app.addHook("onReady", async () => {
    await getDummyHash();
  });

  return app;
}
