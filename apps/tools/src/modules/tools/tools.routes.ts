import { internalHeaders } from "@agentflow/tenancy";
import type { ResolveMembership } from "@agentflow/tenancy";
import { can, type OrgRole, type TenantScope } from "@agentflow/types";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { Config } from "../../config.js";
import { AppError, notFound } from "../../errors.js";
import {
  associateAgentSchema,
  connectionTestSchema,
  toolInputSchema,
  toolPatchSchema,
} from "./tools.schemas.js";
import { definitionByKey, toolDefinitions } from "./catalog.js";
import { ToolsRepository } from "./tools.repository.js";
import { executeTool } from "./tool-executor.js";
import { describeForModel, redactSecrets } from "./agent-tools.js";

const ids = z.object({ id: z.uuid() });
const workflowStepSchema = z.object({
  userId: z.uuid(),
  organizationId: z.uuid(),
  workspaceId: z.uuid(),
  input: z.unknown(),
  /** Set when a model chose this call; recorded in the service log. */
  runId: z.uuid().optional(),
  agentId: z.uuid().optional(),
});
const agentToolsSchema = z.object({
  userId: z.uuid(),
  organizationId: z.uuid(),
  workspaceId: z.uuid(),
  toolIds: z.array(z.uuid()).max(100),
});
const asConfig = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

// `request.tenant` is verified by registerTenancy (see app.ts). A tool in another organization or
// workspace is indistinguishable from one that doesn't exist: both are 404.
export function toolsRoutes(
  app: FastifyInstance,
  repository: ToolsRepository,
  appConfig: Config,
  resolveMembership: ResolveMembership,
) {
  const findTool = async (tenant: TenantScope, id: string) => {
    const tool = await repository.find(tenant, id);
    if (!tool) throw notFound("Tool");
    return tool;
  };

  /** `internal` calls feed models and run records, so the tool's secrets are stripped from what comes back. */
  async function runTool(
    scope: TenantScope,
    id: string,
    input: unknown,
    reply: FastifyReply,
    { internal = false, byModel = false } = {},
  ) {
    const tool = await findTool(scope, id);
    if (!tool.enabled) {
      return reply.code(409).send({ error: { code: "TOOL_DISABLED", message: "Tool is disabled." } });
    }
    const config = asConfig(tool.config);
    let credentials: Record<string, unknown> | null = null;
    try {
      credentials = await repository.credentials(scope, id);
      const result = await executeTool(
        { definitionKey: tool.definitionKey, config },
        credentials,
        input,
        { byModel, platformDatabaseUrl: appConfig.TOOLS_DATABASE_URL },
      );
      return { result: internal ? redactSecrets(result, credentials, config) : result };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Tool execution failed.";
      return reply.code(502).send({
        error: {
          code: "TOOL_EXECUTION_FAILED",
          message: internal ? redactSecrets(message, credentials, config) : message,
        },
      });
    }
  }

  /** Configured HTTP headers often hold secrets: only those who configure tools get them back. */
  const visibleTo = <T extends { config: unknown }>(role: OrgRole, tool: T): T => {
    if (can(role, "tools:manage")) return tool;
    const { headers: _headers, ...config } = asConfig(tool.config);
    return { ...tool, config };
  };

  app.get("/tools/definitions", { config: { permission: "tools:read" } }, async () => toolDefinitions);
  app.get("/tools", { config: { permission: "tools:read" } }, async (request) =>
    (await repository.list(request.tenant)).map((tool) => visibleTo(request.tenant.role, tool)),
  );
  app.post("/tools", { config: { permission: "tools:manage" } }, async (request, reply) => {
    const body = toolInputSchema.parse(request.body);
    const tool = await repository.create(request.tenant, body);
    if (!tool) throw notFound("Tool definition");
    return reply.code(201).send(tool);
  });
  app.get("/tools/:id", { config: { permission: "tools:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    return visibleTo(request.tenant.role, await findTool(request.tenant, id));
  });
  app.patch("/tools/:id", { config: { permission: "tools:manage" } }, async (request) => {
    const { id } = ids.parse(request.params);
    const tool = await repository.update(
      request.tenant,
      id,
      toolPatchSchema.parse(request.body),
    );
    if (!tool) throw notFound("Tool");
    return tool;
  });
  app.delete("/tools/:id", { config: { permission: "tools:manage" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    if (!(await repository.remove(request.tenant, id))) throw notFound("Tool");
    return reply.code(204).send();
  });
  app.post("/tools/:id/test", { config: { permission: "tools:manage" } }, async (request) => {
    const { id } = ids.parse(request.params);
    const tool = await findTool(request.tenant, id);
    const requested = connectionTestSchema.parse(request.body ?? {});
    if (requested.status === "needs_setup" || requested.status === "error") {
      return repository.setConnectionStatus(request.tenant, id, requested.status, requested.error);
    }
    const definition = definitionByKey.get(tool.definitionKey);
    if (!definition?.executable) {
      throw new AppError(409, "CONFLICT", "This tool is saved, but AgentFlow can't run or test it yet.");
    }
    const config = asConfig(tool.config);
    let credentials: Record<string, unknown> | null = null;
    try {
      credentials = await repository.credentials(request.tenant, id);
      await executeTool(
        { definitionKey: tool.definitionKey, config },
        credentials,
        tool.definitionKey === "web_search"
          ? "AgentFlow connectivity test"
          : tool.definitionKey === "postgres"
            ? "SELECT 1"
            : undefined,
        { platformDatabaseUrl: appConfig.TOOLS_DATABASE_URL },
      );
      return repository.setConnectionStatus(request.tenant, id, "connected");
    } catch (error) {
      return repository.setConnectionStatus(
        request.tenant,
        id,
        "error",
        redactSecrets(error instanceof Error ? error.message : "Connection test failed", credentials, config),
      );
    }
  });
  app.post("/tools/:id/execute", { config: { permission: "tools:execute" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    return runTool(request.tenant, id, request.body, reply);
  });

  // For the worker, which runs tool steps of a workflow. Members may run a workflow a developer
  // built, but not call its tools with input of their choosing, so this is not the public route.
  // The gateway never routes /internal/*; membership is still checked here on every step.
  app.post("/internal/tools/:id/execute", async (request, reply) => {
    const { id } = ids.parse(request.params);
    const { userId, organizationId, workspaceId, input, runId, agentId } = workflowStepSchema.parse(request.body);
    const membership = await resolveMembership(userId, { organizationId, workspaceId }, request.id);
    if (!membership || !can(membership.role, "runs:create")) {
      return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Not allowed to run this." } });
    }
    if (runId) request.log.info({ runId, agentId, toolId: id }, "agent tool call");
    return runTool(membership, id, input, reply, { internal: true, byModel: Boolean(agentId) });
  });

  // Also for the worker: what to offer an agent's model.
  app.post("/internal/agents/:id/tools", async (request, reply) => {
    const { id } = ids.parse(request.params);
    const { userId, organizationId, workspaceId, toolIds } = agentToolsSchema.parse(request.body);
    const membership = await resolveMembership(userId, { organizationId, workspaceId }, request.id);
    if (!membership || !can(membership.role, "runs:create")) {
      return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Not allowed to run this." } });
    }
    return (await repository.forAgent(membership, id, toolIds)).map(describeForModel);
  });
  app.get("/tools/:id/agents", { config: { permission: "tools:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    await findTool(request.tenant, id);
    return repository.associations(request.tenant, id);
  });
  app.post("/tools/:id/agents", { config: { permission: "tools:attach" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    await findTool(request.tenant, id);
    const association = associateAgentSchema.parse(request.body);
    if (!(await agentExists(appConfig.AGENT_SERVICE_URL, appConfig.INTERNAL_API_TOKEN, association.agentId, request.tenant)))
      throw notFound("Agent");
    await repository.associate(
      request.tenant,
      id,
      association.agentId,
      association.config,
    );
    return reply.code(201).send(association);
  });
  app.delete("/tools/:id/agents/:agentId", { config: { permission: "tools:attach" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    const { agentId } = z.object({ agentId: z.uuid() }).parse(request.params);
    if (!(await repository.unassociate(request.tenant, id, agentId)))
      throw notFound("Tool association");
    return reply.code(204).send();
  });
}

async function agentExists(agentUrl: string, internalToken: string, agentId: string, scope: TenantScope) {
  const response = await fetch(
    `${agentUrl.replace(/\/$/, "")}/internal/agents/${agentId}/lookup`,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...internalHeaders(internalToken) },
      body: JSON.stringify({ organizationId: scope.organizationId, workspaceId: scope.workspaceId }),
    },
  );
  if (response.status === 404) return false;
  if (!response.ok)
    throw new Error(`Agent lookup returned ${response.status}`);
  return true;
}
