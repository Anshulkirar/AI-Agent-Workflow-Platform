import { observabilityOptions, registerObservability } from "@agentflow/observability";
import type { Pool } from "@agentflow/db";
import { createEntitlementsResolver, createMembershipResolver, registerTenancy, type ResolveEntitlements, type ResolveMembership, registerSecurityHeaders } from "@agentflow/tenancy";
import { createEmbeddingProvider, type EmbeddingProvider } from "@agentflow/embeddings";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import type { Config } from "./config.js";
import { registerErrorHandling } from "./errors.js";
import { SourcesRepository } from "./modules/sources/sources.repository.js";
import { sourcesRoutes } from "./modules/sources/sources.routes.js";

export type AppDeps = {
  config: Config;
  db: Pool;
  /** Defaults to asking the auth service; tests pass a fake. */
  resolveMembership?: ResolveMembership;
  /** Defaults to asking the auth service; tests pass a fake. */
  resolveEntitlements?: ResolveEntitlements;
  /** Defaults to the configured provider; tests pass a fake. */
  embedder?: EmbeddingProvider;
};

export function buildApp({
  config,
  db,
  resolveMembership = createMembershipResolver(config.AUTH_SERVICE_URL, config.INTERNAL_API_TOKEN),
  resolveEntitlements = createEntitlementsResolver(config.AUTH_SERVICE_URL, config.INTERNAL_API_TOKEN),
  embedder = createEmbeddingProvider({
    provider: config.EMBEDDING_PROVIDER,
    apiKey: config.OPENAI_API_KEY,
    model: config.EMBEDDING_MODEL,
    baseUrl: config.EMBEDDINGS_BASE_URL,
  }),
}: AppDeps): FastifyInstance {
  const app = Fastify({ ...observabilityOptions("knowledge", config.LOG_LEVEL), trustProxy: true, bodyLimit: 256 * 1024 });
  registerObservability(app);
  registerSecurityHeaders(app, { production: config.NODE_ENV === "production" });
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  app.register(multipart, { limits: { fileSize: config.KNOWLEDGE_MAX_FILE_BYTES, files: 1 } });
  app.addHook("onClose", async () => { await redis.quit(); });
  registerErrorHandling(app);
  registerTenancy(app, resolveMembership, config.INTERNAL_API_TOKEN);
  sourcesRoutes(app, new SourcesRepository(db), config, async (id) => {
    await redis.rpush("agentflow:knowledge:queue", id);
  }, embedder, resolveMembership, resolveEntitlements);
  app.get("/health", async (_request, reply) => {
    try {
      await db.query("SELECT 1");
      await redis.ping();
      return { status: "ok", service: "knowledge", db: "ok", redis: "ok" };
    } catch (error) {
      app.log.warn(error, "health check: dependency unreachable");
      return reply.code(503).send({ status: "degraded", service: "knowledge" });
    }
  });
  return app;
}
