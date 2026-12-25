import { canOnResource } from "@agentflow/types";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, conflict, forbidden, notFound } from "../../errors.js";
import type { ResolveEntitlements } from "@agentflow/tenancy";
import {
  agentInputSchema,
  agentPatchSchema,
  createVersionSchema,
  rollbackSchema,
} from "./agents.schemas.js";
import { AgentsRepository } from "./agents.repository.js";

const ids = z.object({ id: z.uuid() });
const versionIds = z.object({
  id: z.uuid(),
  version: z.coerce.number().int().positive(),
});

// `request.tenant` is verified by registerTenancy (see app.ts). An agent in another organization or
// workspace is indistinguishable from one that doesn't exist: both are 404.
export function agentsRoutes(
  app: FastifyInstance,
  repository: AgentsRepository,
  resolveEntitlements: ResolveEntitlements,
) {
  // Fail closed: without the plan, nothing is created.
  const planOf = (organizationId: string, requestId: string) =>
    resolveEntitlements(organizationId, requestId).catch(() => {
      throw new AppError(503, "SERVICE_UNAVAILABLE", "Your plan limits could not be checked. Try again shortly.");
    });
  app.post("/agents", { config: { permission: "agents:write" } }, async (request, reply) => {
    const input = agentInputSchema.parse(request.body) as never;
    const plan = await planOf(request.tenant.organizationId, request.id);
    return reply.code(201).send(await repository.create(request.tenant, input, plan));
  });
  app.get("/agents", { config: { permission: "agents:read" } }, async (request) => repository.list(request.tenant));
  app.get("/agents/:id", { config: { permission: "agents:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    const agent = await repository.find(request.tenant, id);
    if (!agent) throw notFound("Agent");
    return agent;
  });
  app.put("/agents/:id", { config: { permission: "agents:write" } }, async (request) => {
    const { id } = ids.parse(request.params);
    const agent = await repository.update(
      request.tenant,
      id,
      agentInputSchema.parse(request.body) as never,
    );
    if (!agent) throw notFound("Agent");
    return agent;
  });
  app.patch("/agents/:id", { config: { permission: "agents:write" } }, async (request) => {
    const { id } = ids.parse(request.params);
    const agent = await repository.update(
      request.tenant,
      id,
      agentPatchSchema.parse(request.body) as never,
    );
    if (!agent) throw notFound("Agent");
    return agent;
  });
  app.delete("/agents/:id", { config: { permission: "agents:delete" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    const agent = await repository.find(request.tenant, id);
    if (!agent) throw notFound("Agent");
    // Resource level: you may delete what you created; anyone else's takes agents:delete_any.
    if (!canOnResource(request.tenant, agent.ownerId, "agents:delete_any")) {
      throw forbidden("You can only delete agents you created.");
    }
    if (!(await repository.remove(request.tenant, id))) throw notFound("Agent");
    return reply.code(204).send();
  });
  app.get("/agents/:id/versions", { config: { permission: "agents:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    if (!(await repository.find(request.tenant, id))) throw notFound("Agent");
    return repository.versions(request.tenant, id);
  });
  app.post("/agents/:id/versions", { config: { permission: "agents:write" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    const body = createVersionSchema.parse(request.body);
    const version = await repository.createVersion(
      request.tenant,
      id,
      {
        instructions: body.instructions,
        tools: body.tools,
        knowledge: body.knowledge,
        settings: body.settings,
        workflow: body.workflow,
      },
      body.changelog,
    );
    if (version === null) throw notFound("Agent");
    return reply.code(201).send({ agentId: id, version, ...body });
  });
  app.get("/agents/:id/versions/:version", { config: { permission: "agents:read" } }, async (request) => {
    const { id, version } = versionIds.parse(request.params);
    const found = await repository.version(request.tenant, id, version);
    if (!found) throw notFound("Agent version");
    return found;
  });
  app.post("/agents/:id/versions/:version/rollback", { config: { permission: "agents:write" } }, async (request, reply) => {
    const { id, version } = versionIds.parse(request.params);
    const body = rollbackSchema.parse(request.body);
    const result = await repository.rollback(request.tenant, id, version, body.expectedCurrentVersion, body.reason);
    if ("error" in result) {
      if (result.error === "stale") throw conflict(`The agent is now at version ${result.current}. Review it before rolling back.`);
      if (result.error === "current") throw conflict("That version is already the current one.");
      throw notFound("Agent version");
    }
    return reply.code(201).send(await repository.find(request.tenant, id));
  });
  app.post("/agents/:id/versions/:version/activate", { config: { permission: "agents:write" } }, async (request) => {
    const { id, version } = versionIds.parse(request.params);
    if (!(await repository.activateVersion(request.tenant, id, version)))
      throw notFound("Agent version");
    return repository.find(request.tenant, id);
  });
}
