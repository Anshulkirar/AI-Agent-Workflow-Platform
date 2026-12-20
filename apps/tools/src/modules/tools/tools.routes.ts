import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Config } from "../../config.js";
import { forbidden, notFound, unauthenticated } from "../../errors.js";
import {
  associateAgentSchema,
  connectionTestSchema,
  toolInputSchema,
  toolPatchSchema,
} from "./tools.schemas.js";
import { toolDefinitions, ToolsRepository } from "./tools.repository.js";
import { executeTool } from "./tool-executor.js";

const ids = z.object({ id: z.uuid() });
const userIdSchema = z.uuid();
const asConfig = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

export function toolsRoutes(
  app: FastifyInstance,
  repository: ToolsRepository,
  config: Config,
) {
  app.addHook("preHandler", async (request) => {
    if (request.url === "/health" || request.url.startsWith("/internal/")) return;
    const value = request.headers["x-user-id"];
    const user = Array.isArray(value) ? value[0] : value;
    const parsed = userIdSchema.safeParse(user);
    if (!parsed.success) throw unauthenticated();
    request.headers["x-user-id"] = parsed.data;
  });

  app.get("/tools/definitions", async () => toolDefinitions);
  app.get("/tools", async (request) =>
    repository.list(String(request.headers["x-user-id"])),
  );
  app.post("/tools", async (request, reply) => {
    const body = toolInputSchema.parse(request.body);
    const tool = await repository.create(
      String(request.headers["x-user-id"]),
      body,
    );
    if (!tool) throw notFound("Tool definition");
    return reply.code(201).send(tool);
  });
  app.get("/tools/:id", async (request) => {
    const { id } = ids.parse(request.params);
    const tool = await repository.find(
      String(request.headers["x-user-id"]),
      id,
    );
    if (!tool) throw await inaccessible(repository, id);
    return tool;
  });
  app.patch("/tools/:id", async (request) => {
    const { id } = ids.parse(request.params);
    await assertOwned(repository, id, String(request.headers["x-user-id"]));
    return repository.update(
      String(request.headers["x-user-id"]),
      id,
      toolPatchSchema.parse(request.body),
    );
  });
  app.delete("/tools/:id", async (request, reply) => {
    const { id } = ids.parse(request.params);
    await assertOwned(repository, id, String(request.headers["x-user-id"]));
    await repository.remove(String(request.headers["x-user-id"]), id);
    return reply.code(204).send();
  });
  app.post("/tools/:id/test", async (request) => {
    const { id } = ids.parse(request.params);
    const user = String(request.headers["x-user-id"]);
    await assertOwned(repository, id, user);
    const requested = connectionTestSchema.parse(request.body);
    if (requested.status === "needs_setup" || requested.status === "error") {
      return repository.setConnectionStatus(user, id, requested.status, requested.error);
    }
    const tool = await repository.find(user, id);
    if (!tool) throw notFound("Tool");
    try {
      await executeTool(
        { definitionKey: tool.definitionKey, config: asConfig(tool.config) },
        await repository.credentials(user, id),
        tool.definitionKey === "web_search"
          ? "AgentFlow connectivity test"
          : tool.definitionKey === "postgres"
            ? "SELECT 1"
            : undefined,
      );
      return repository.setConnectionStatus(user, id, "connected");
    } catch (error) {
      return repository.setConnectionStatus(
        user,
        id,
        "error",
        error instanceof Error ? error.message : "Connection test failed",
      );
    }
  });
  app.post("/tools/:id/execute", async (request, reply) => {
    const { id } = ids.parse(request.params);
    const user = String(request.headers["x-user-id"]);
    await assertOwned(repository, id, user);
    const tool = await repository.find(user, id);
    if (!tool) throw notFound("Tool");
    if (!tool.enabled) {
      return reply.code(409).send({ error: { code: "TOOL_DISABLED", message: "Tool is disabled." } });
    }
    try {
      return {
        result: await executeTool(
          { definitionKey: tool.definitionKey, config: asConfig(tool.config) },
          await repository.credentials(user, id),
          request.body,
        ),
      };
    } catch (error) {
      return reply.code(502).send({
        error: {
          code: "TOOL_EXECUTION_FAILED",
          message: error instanceof Error ? error.message : "Tool execution failed.",
        },
      });
    }
  });
  app.get("/tools/:id/agents", async (request) => {
    const { id } = ids.parse(request.params);
    await assertOwned(repository, id, String(request.headers["x-user-id"]));
    return repository.associations(String(request.headers["x-user-id"]), id);
  });
  app.post("/tools/:id/agents", async (request, reply) => {
    const { id } = ids.parse(request.params);
    const user = String(request.headers["x-user-id"]);
    await assertOwned(repository, id, user);
    const association = associateAgentSchema.parse(request.body);
    if (
      !(await agentOwnedBy(config.AGENT_SERVICE_URL, association.agentId, user))
    )
      throw forbidden();
    await repository.associate(
      user,
      id,
      association.agentId,
      association.config,
    );
    return reply.code(201).send(association);
  });
  app.delete("/tools/:id/agents/:agentId", async (request, reply) => {
    const { id } = ids.parse(request.params);
    const { agentId } = z.object({ agentId: z.uuid() }).parse(request.params);
    const user = String(request.headers["x-user-id"]);
    await assertOwned(repository, id, user);
    if (!(await repository.unassociate(user, id, agentId)))
      throw notFound("Tool association");
    return reply.code(204).send();
  });
}

async function assertOwned(
  repository: ToolsRepository,
  id: string,
  user: string,
) {
  const owner = await repository.findOwner(id);
  if (!owner) throw notFound("Tool");
  if (owner !== user) throw forbidden();
}
async function inaccessible(repository: ToolsRepository, id: string) {
  if (await repository.findOwner(id)) throw forbidden();
  return notFound("Tool");
}
async function agentOwnedBy(agentUrl: string, agentId: string, userId: string) {
  const response = await fetch(
    `${agentUrl.replace(/\/$/, "")}/internal/agents/${agentId}/owner`,
  );
  if (response.status === 404) return false;
  if (!response.ok)
    throw new Error(`Agent ownership service returned ${response.status}`);
  return ((await response.json()) as { userId: string }).userId === userId;
}
