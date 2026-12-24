import { internalHeaders } from "@agentflow/tenancy";
import { randomUUID } from "node:crypto";
import { createLocalStorage } from "@agentflow/storage";
import { EmbeddingError, type EmbeddingProvider } from "@agentflow/embeddings";
import type { ResolveEntitlements, ResolveMembership } from "@agentflow/tenancy";
import { can, canOnResource, type TenantContext, type TenantScope } from "@agentflow/types";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { z } from "zod";
import type { Config } from "../../config.js";
import { AppError, forbidden, notFound } from "../../errors.js";
import { checkFile } from "./file-types.js";
import { retrieveSchema, sourcePatchSchema, textSourceSchema, uploadSchema, urlSourceSchema } from "./sources.schemas.js";
import { SourcesRepository } from "./sources.repository.js";

const ids = z.object({ id: z.uuid() });

export function sourcesRoutes(app: FastifyInstance, repository: SourcesRepository, config: Config, redisQueue: (id: string) => Promise<void>, embedder: EmbeddingProvider, resolveMembership: ResolveMembership, resolveEntitlements: ResolveEntitlements) {
  // Fail closed: without the plan, nothing is stored.
  const planOf = (organizationId: string, requestId: string) =>
    resolveEntitlements(organizationId, requestId).catch(() => {
      throw new AppError(503, "SERVICE_UNAVAILABLE", "Your plan limits could not be checked. Try again shortly.");
    });
  const storage = createLocalStorage(config.KNOWLEDGE_STORAGE_DIR);
  // `request.tenant` is verified by registerTenancy (see app.ts). Another tenant's source is a 404.
  app.get("/knowledge", { config: { permission: "knowledge:read" } }, async (request) => repository.list(request.tenant));
  const embedQuery = async (query: string, log: FastifyBaseLogger) => {
    try {
      const [vector] = await embedder.embed([query]);
      return vector!;
    } catch (error) {
      if (!(error instanceof EmbeddingError)) throw error;
      log.warn({ reason: error.message }, "query embedding failed");
      throw new AppError(503, "SERVICE_UNAVAILABLE", `Search is unavailable. ${error.message}`);
    }
  };

  // For the worker, before it calls an agent's model. The gateway never routes /internal/*;
  // membership is still checked, and only the workspace's own sources are ever searched.
  app.post("/internal/agents/:id/retrieve", async (request) => {
    const { id } = ids.parse(request.params);
    const body = retrieveSchema.parse(request.body);
    const membership = await resolveMembership(body.userId, { organizationId: body.organizationId, workspaceId: body.workspaceId }, request.id);
    if (!membership || !can(membership.role, "runs:create")) throw forbidden("Not allowed to run this.");
    const linked = await repository.linkedSources(membership, id, body.sourceIds);
    const ready = linked.filter((source) => source.status === "ready").map((source) => source.id);
    // Nothing to search: don't pay for an embedding.
    if (!ready.length) return { linked: linked.length, ready: 0, results: [] };
    const vector = await embedQuery(body.query, request.log);
    const results = await repository.search(membership, vector, embedder.model, body.topK, ready);
    return { linked: linked.length, ready: ready.length, results };
  });

  // A read, despite being a POST: viewers may search.
  app.post("/knowledge/search", { config: { permission: "knowledge:read" } }, async (request) => {
    const body = z.object({ query: z.string().trim().min(1).max(10_000), limit: z.coerce.number().int().min(1).max(50).default(5) }).parse(request.body);
    const vector = await embedQuery(body.query, request.log);
    const results = await repository.search(request.tenant, vector, embedder.model, body.limit);
    return { query: body.query, results };
  });
  app.post("/knowledge", { config: { permission: "knowledge:write" } }, async (request, reply) => {
    const raw = textSourceSchema.safeParse(request.body);
    const body = raw.success ? raw.data : urlSourceSchema.parse(request.body);
    const source = await repository.create(request.tenant, {
      name: body.name, type: body.type, collectionId: body.collectionId, tags: body.tags,
      url: body.type === "url" ? body.url : undefined,
      textContent: body.type === "text" ? body.text : undefined,
    }, await planOf(request.tenant.organizationId, request.id));
    await redisQueue(source.id);
    return reply.code(201).send(source);
  });
  app.post("/knowledge/upload", { config: { permission: "knowledge:write" } }, async (request, reply) => {
    if (!request.isMultipart()) throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "Send the file as multipart/form-data.");
    const fields: Record<string, string> = {};
    let file: { filename: string; mimetype: string; data: Buffer } | undefined;
    // The plugin rejects a second file and stops an oversized one mid-stream (413).
    for await (const part of request.parts()) {
      if (part.type === "file") file = { filename: part.filename, mimetype: part.mimetype, data: await part.toBuffer() };
      else fields[part.fieldname] = String(part.value);
    }
    if (!file) throw new AppError(400, "BAD_REQUEST", "Exactly one file is required.");
    const kind = checkFile(file.filename, file.mimetype, file.data);
    const metadata = uploadSchema.parse({
      name: fields.name?.trim() || file.filename.slice(0, 200),
      collectionId: fields.collectionId?.trim() || "general",
      tags: fields.tags ? fields.tags.split(",").map((tag) => tag.trim()).filter(Boolean) : [],
    });
    const plan = await planOf(request.tenant.organizationId, request.id);
    // The stored name is ours: nothing the client sends ends up in a path.
    const key = `${randomUUID()}.${kind}`;
    await storage.put(key, file.data);
    let source;
    try {
      source = await repository.create(request.tenant, { ...metadata, type: "file", fileKind: kind, storagePath: key, sizeBytes: file.data.length }, plan);
    } catch (error) {
      await storage.delete(key);
      throw error;
    }
    await redisQueue(source.id);
    return reply.code(201).send(source);
  });
  app.get("/knowledge/:id", { config: { permission: "knowledge:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    return findSource(repository, request.tenant, id);
  });
  app.patch("/knowledge/:id", { config: { permission: "knowledge:write" } }, async (request) => {
    const { id } = ids.parse(request.params);
    await findManageableSource(repository, request.tenant, id);
    return repository.update(request.tenant, id, sourcePatchSchema.parse(request.body));
  });
  app.delete("/knowledge/:id", { config: { permission: "knowledge:write" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    await findManageableSource(repository, request.tenant, id);
    const storagePath = await repository.remove(request.tenant, id);
    if (storagePath) await storage.delete(storagePath);
    return reply.code(204).send();
  });
  app.post("/knowledge/:id/retry", { config: { permission: "knowledge:write" } }, async (request) => {
    const { id } = ids.parse(request.params);
    await findManageableSource(repository, request.tenant, id);
    await repository.retry(request.tenant, id);
    await redisQueue(id);
    return repository.find(request.tenant, id);
  });
  app.post("/knowledge/:id/agents", { config: { permission: "knowledge:write" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    await findManageableSource(repository, request.tenant, id);
    const { agentId } = z.object({ agentId: z.uuid() }).parse(request.body);
    if (!(await agentExists(config.AGENT_SERVICE_URL, config.INTERNAL_API_TOKEN, agentId, request.tenant))) throw notFound("Agent");
    await repository.associate(request.tenant, id, agentId);
    return reply.code(201).send({ agentId });
  });
  app.delete("/knowledge/:id/agents/:agentId", { config: { permission: "knowledge:write" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    const { agentId } = z.object({ agentId: z.uuid() }).parse(request.params);
    await findManageableSource(repository, request.tenant, id);
    if (!(await repository.unassociate(request.tenant, id, agentId))) throw notFound("Knowledge association");
    return reply.code(204).send();
  });
}

async function findSource(repository: SourcesRepository, scope: TenantScope, id: string) {
  const source = await repository.find(scope, id);
  if (!source) throw notFound();
  return source;
}

/** For changes to a source: its creator, or a role that manages everyone's. */
async function findManageableSource(repository: SourcesRepository, tenant: TenantContext, id: string) {
  const source = await findSource(repository, tenant, id);
  if (!canOnResource(tenant, source.ownerId, "knowledge:manage_any")) {
    throw forbidden("You can only change knowledge sources you added.");
  }
  return source;
}

async function agentExists(agentUrl: string, internalToken: string, agentId: string, scope: TenantScope) {
  const response = await fetch(`${agentUrl.replace(/\/$/, "")}/internal/agents/${agentId}/lookup`, {
    method: "POST",
    headers: { "content-type": "application/json", ...internalHeaders(internalToken) },
    body: JSON.stringify({ organizationId: scope.organizationId, workspaceId: scope.workspaceId }),
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`Agent lookup returned ${response.status}`);
  return true;
}

