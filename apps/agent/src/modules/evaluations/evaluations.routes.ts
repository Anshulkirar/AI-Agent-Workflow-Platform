import { can } from "@agentflow/types";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { forbidden, notFound } from "../../errors.js";
import type { AgentsRepository } from "../agents/agents.repository.js";
import { datasetSchema, startEvaluationSchema } from "./evaluations.schemas.js";
import type { EvaluationsRepository } from "./evaluations.repository.js";

const ids = z.object({ id: z.uuid() });
const datasetIds = z.object({ id: z.uuid(), datasetId: z.uuid() });
const evaluationIds = z.object({ id: z.uuid(), evaluationId: z.uuid() });

export function evaluationsRoutes(app: FastifyInstance, evaluations: EvaluationsRepository, agents: AgentsRepository) {
  /** 404 for an agent of another workspace, as everywhere. */
  const agentId = async (request: FastifyRequest) => {
    const { id } = ids.parse(request.params);
    if (!(await agents.find(request.tenant, id))) throw notFound("Agent");
    return id;
  };
  const read = { config: { permission: "agents:read" } } as const;
  const write = { config: { permission: "agents:write" } } as const;

  app.get("/agents/:id/datasets", read, async (request) => evaluations.datasets(request.tenant, await agentId(request)));
  app.post("/agents/:id/datasets", write, async (request, reply) => {
    const id = await agentId(request);
    return reply.code(201).send(await evaluations.saveDataset(request.tenant, id, datasetSchema.parse(request.body)));
  });
  app.put("/agents/:id/datasets/:datasetId", write, async (request) => {
    const { datasetId } = datasetIds.parse(request.params);
    const saved = await evaluations.saveDataset(request.tenant, await agentId(request), datasetSchema.parse(request.body), datasetId);
    if (!saved) throw notFound("Dataset");
    return saved;
  });
  app.delete("/agents/:id/datasets/:datasetId", write, async (request, reply) => {
    const { datasetId } = datasetIds.parse(request.params);
    if (!(await evaluations.removeDataset(request.tenant, await agentId(request), datasetId))) throw notFound("Dataset");
    return reply.code(204).send();
  });

  app.get("/agents/:id/evaluations", read, async (request) => evaluations.list(request.tenant, await agentId(request)));
  app.get("/agents/:id/evaluations/:evaluationId", read, async (request) => {
    const { evaluationId } = evaluationIds.parse(request.params);
    const found = await evaluations.find(request.tenant, await agentId(request), evaluationId);
    if (!found) throw notFound("Evaluation");
    return found;
  });
  // Running costs credits, so it takes the permission that running an agent does.
  app.post("/agents/:id/evaluations", { config: { permission: "runs:create" } }, async (request, reply) => {
    const id = await agentId(request);
    const body = startEvaluationSchema.parse(request.body);
    // Trying a version with its tools acts in the outside world: that is for people who may edit agents.
    if (body.allowTools && !can(request.tenant.role, "agents:write")) throw forbidden("Only people who can edit agents may evaluate with tools on.");
    const started = await evaluations.start(request.tenant, id, body.datasetId, body.version, body.allowTools);
    if (!started) throw notFound("Dataset or version");
    return reply.code(201).send(started);
  });
}
