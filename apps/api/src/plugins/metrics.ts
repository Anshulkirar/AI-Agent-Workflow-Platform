import { createHash, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import type { Redis } from "ioredis";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Counts the gateway's requests and serves them from a second server, so metrics never share the
 * public port. That server is for monitoring systems on a private network, which must also send
 * `Authorization: Bearer <METRICS_TOKEN>`. Without a token it answers nobody.
 */
export function registerMetrics(app: FastifyInstance, token: string | undefined, redis?: Redis) {
  const startedAt = Date.now();
  let requests = 0;
  let responses = 0;
  let responseTimeMs = 0;

  app.addHook("onRequest", async () => { requests++; });
  app.addHook("onResponse", async (request, reply) => {
    responses++;
    responseTimeMs += reply.elapsedTime;
  });

  const server = Fastify({ logger: false });
  const expected = token ? digest(`Bearer ${token}`) : undefined;

  server.get("/metrics", async (request, reply) => {
    const supplied = request.headers.authorization;
    // Digests have equal length, so the comparison takes constant time whatever was sent.
    if (!expected || !supplied || !timingSafeEqual(digest(supplied), expected)) {
      return reply
        .code(401)
        .header("www-authenticate", "Bearer")
        .send({ error: { code: "UNAUTHENTICATED", message: "A valid metrics token is required." } });
    }
    let queues: Record<string, number> = {};
    if (redis) {
      try {
        queues = {
          execution: await redis.llen("agentflow:execution:queue"),
          knowledge: await redis.llen("agentflow:knowledge:queue"),
        };
      } catch {}
    }
    return {
      service: "api",
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      requests,
      responses,
      averageResponseTimeMs: responses ? Number((responseTimeMs / responses).toFixed(2)) : 0,
      queues,
    };
  });

  app.decorate("metricsServer", server);
  app.addHook("onClose", async () => server.close());
}

declare module "fastify" {
  interface FastifyInstance {
    /** Internal-only server for GET /metrics; index.ts gives it its own port. */
    metricsServer: FastifyInstance;
  }
}
