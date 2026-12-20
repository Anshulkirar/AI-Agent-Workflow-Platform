import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";

export function registerMetrics(app: FastifyInstance, redis?: Redis) {
  const startedAt = Date.now();
  let requests = 0;
  let responses = 0;
  let responseTimeMs = 0;

  app.addHook("onRequest", async () => { requests++; });
  app.addHook("onResponse", async (request, reply) => {
    responses++;
    responseTimeMs += reply.elapsedTime;
  });

  app.get("/metrics", { config: { rateLimit: false } } as never, async (_request, reply) => {
    let queues: Record<string, number> = {};
    if (redis) {
      try {
        queues = {
          execution: await redis.llen("agentflow:execution:queue"),
          knowledge: await redis.llen("agentflow:knowledge:queue"),
        };
      } catch {}
    }
    return reply.send({
      service: "api",
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      requests,
      responses,
      averageResponseTimeMs: responses ? Number((responseTimeMs / responses).toFixed(2)) : 0,
      queues,
    });
  });
}
