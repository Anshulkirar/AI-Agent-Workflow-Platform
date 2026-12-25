import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import { z } from "zod";
import type { RunsRepository } from "../runs/runs.repository.js";
import type { ApprovalsRepository } from "./approvals.repository.js";
import { commentSchema, decisionSchema, listSchema } from "./approvals.schemas.js";

const ids = z.object({ id: z.uuid() });
const queueKey = "agentflow:execution:queue";

/*
 * Seeing approvals needs runs:read, like the runs they belong to. Commenting and deciding need
 * runs:create, and deciding also the role the approval node asked for (checked in the repository).
 */
export function approvalsRoutes(app: FastifyInstance, approvals: ApprovalsRepository, runs: RunsRepository, redis: Redis) {
  app.get("/approvals", { config: { permission: "runs:read" } }, async (request) => {
    const query = listSchema.parse(request.query);
    return approvals.list(request.tenant, { ...query, actionable: query.actionable === "true" });
  });

  app.get("/approvals/:id", { config: { permission: "runs:read" } }, async (request) => {
    return approvals.find(request.tenant, ids.parse(request.params).id);
  });

  app.post("/approvals/:id/comments", { config: { permission: "runs:create" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    await approvals.comment(request.tenant, id, commentSchema.parse(request.body).comment);
    return reply.code(201).send(await approvals.find(request.tenant, id));
  });

  app.post("/approvals/:id/decision", { config: { permission: "runs:create" } }, async (request) => {
    const { id } = ids.parse(request.params);
    const body = decisionSchema.parse(request.body);
    const { runId, resume } = await approvals.decide(request.tenant, id, body.decision === "approve", body.comment || null);
    await runs.addLog(runId, "info", body.decision === "approve" ? "Approval granted" : "Approval rejected");
    // The decision is saved. If the queue can't be reached the worker's sweep picks the run up.
    if (resume) await redis.rpush(queueKey, runId).catch((error) => request.log.error(error, "could not queue the resumed run"));
    return approvals.find(request.tenant, id);
  });
}
