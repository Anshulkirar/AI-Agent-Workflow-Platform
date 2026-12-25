import { canOnResource } from "@agentflow/types";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, forbidden, notFound } from "../../errors.js";
import type { ResolveEntitlements } from "@agentflow/tenancy";
import {
  createVersionSchema,
  workflowInputSchema,
  workflowPatchSchema,
  workflowUpdateSchema,
} from "./workflows.schemas.js";
import { WorkflowsRepository } from "./workflows.repository.js";

const ids = z.object({ id: z.uuid() });
const versionIds = z.object({
  id: z.uuid(),
  version: z.coerce.number().int().positive(),
});
const scopeSchema = z.object({
  organizationId: z.uuid(),
  workspaceId: z.uuid(),
  version: z.number().int().positive().optional(),
});

// `request.tenant` is verified by registerTenancy (see app.ts). A workflow in another organization or
// workspace is indistinguishable from one that doesn't exist: both are 404.
export function workflowsRoutes(
  app: FastifyInstance,
  repository: WorkflowsRepository,
  resolveEntitlements: ResolveEntitlements,
) {
  // Fail closed: without the plan, nothing is created.
  const planOf = (organizationId: string, requestId: string) =>
    resolveEntitlements(organizationId, requestId).catch(() => {
      throw new AppError(503, "SERVICE_UNAVAILABLE", "Your plan limits could not be checked. Try again shortly.");
    });
  app.post("/workflows", { config: { permission: "workflows:write" } }, async (request, reply) => {
    const input = workflowInputSchema.parse(request.body) as never;
    const plan = await planOf(request.tenant.organizationId, request.id);
    const workflow = await repository.create(request.tenant, input, plan);
    return reply.code(201).send(workflow);
  });

  app.get("/workflows", { config: { permission: "workflows:read" } }, async (request) => repository.list(request.tenant));
  app.get("/workflows/:id", { config: { permission: "workflows:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    const workflow = await repository.find(request.tenant, id);
    if (!workflow) throw notFound("Workflow");
    return workflow;
  });
  app.put("/workflows/:id", { config: { permission: "workflows:write" } }, async (request) => {
    const { id } = ids.parse(request.params);
    const workflow = await repository.update(
      request.tenant,
      id,
      workflowUpdateSchema.parse(request.body),
    );
    if (!workflow) throw notFound("Workflow");
    return workflow;
  });
  app.patch("/workflows/:id", { config: { permission: "workflows:write" } }, async (request) => {
    const { id } = ids.parse(request.params);
    const workflow = await repository.update(
      request.tenant,
      id,
      workflowPatchSchema.parse(request.body),
    );
    if (!workflow) throw notFound("Workflow");
    return workflow;
  });
  app.delete("/workflows/:id", { config: { permission: "workflows:delete" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    const workflow = await repository.find(request.tenant, id);
    if (!workflow) throw notFound("Workflow");
    // Resource level: you may delete what you created; anyone else's takes workflows:delete_any.
    if (!canOnResource(request.tenant, workflow.ownerId, "workflows:delete_any")) {
      throw forbidden("You can only delete workflows you created.");
    }
    if (!(await repository.remove(request.tenant, id))) throw notFound("Workflow");
    return reply.code(204).send();
  });

  app.get("/workflows/:id/versions", { config: { permission: "workflows:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    if (!(await repository.find(request.tenant, id)))
      throw notFound("Workflow");
    return repository.versions(request.tenant, id);
  });
  app.post("/workflows/:id/versions", { config: { permission: "workflows:write" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    const body = createVersionSchema.parse(request.body);
    const workflow = await repository.find(request.tenant, id);
    if (!workflow) throw notFound("Workflow");
    const settings = body.settings ?? workflow.settings;
    const version = await repository.createVersion(
      request.tenant,
      id,
      body.graph,
      settings,
      body.changelog,
    );
    return reply.code(201).send({
      workflowId: id,
      version,
      graph: body.graph,
      settings,
      changelog: body.changelog ?? null,
    });
  });
  app.get("/workflows/:id/versions/:version", { config: { permission: "workflows:read" } }, async (request) => {
    const { id, version } = versionIds.parse(request.params);
    const found = await repository.version(request.tenant, id, version);
    if (!found) throw notFound("Workflow version");
    return found;
  });
  app.post("/workflows/:id/versions/:version/activate", { config: { permission: "workflows:write" } }, async (request) => {
    const { id, version } = versionIds.parse(request.params);
    if (!(await repository.activateVersion(request.tenant, id, version)))
      throw notFound("Workflow version");
    return repository.find(request.tenant, id);
  });

  // For execution and the worker. POST, so that fetching a user-supplied URL can't reach it.
  app.post("/internal/workflows/:id/lookup", async (request) => {
    const { id } = ids.parse(request.params);
    const scope = scopeSchema.parse(request.body);
    const workflow = await repository.find(scope, id);
    if (!workflow) throw notFound("Workflow");
    const { name, settings } = workflow;
    // A sub-workflow or loop may be pinned to a version.
    const pinned = scope.version ? await repository.version(scope, id, scope.version) : null;
    if (scope.version && !pinned) throw notFound("Workflow version");
    return { id, name, graph: pinned?.graph ?? workflow.graph, settings, version: scope.version ?? workflow.version };
  });
}
