import { traceIdForRun } from "@agentflow/observability";
import { internalHeaders } from "@agentflow/tenancy";
import { canOnResource, CREDIT_PRICING, type TenantContext, type TenantScope } from "@agentflow/types";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import { z } from "zod";
import type { Config } from "../../config.js";
import { conflict, forbidden, notFound } from "../../errors.js";
import { RunsRepository } from "./runs.repository.js";
import { createRunSchema, idempotencyKeySchema, logSchema, retrySchema } from "./runs.schemas.js";
import { AppError } from "../../errors.js";

const ids = z.object({ id: z.uuid() });
const queueKey = "agentflow:execution:queue";

// `request.tenant` is verified by registerTenancy (see app.ts). A run in another organization or
// workspace is indistinguishable from one that doesn't exist: both are 404.
export function runsRoutes(
  app: FastifyInstance,
  repository: RunsRepository,
  redis: Redis,
  config: Config,
) {
  const findRun = async (tenant: TenantScope, id: string) => {
    const run = await repository.find(tenant, id);
    if (!run) throw notFound("Run");
    return run;
  };

  /** For changes to a run: its starter, or a role that manages everyone's. */
  const findManageableRun = async (tenant: TenantContext, id: string) => {
    const run = await findRun(tenant, id);
    if (!canOnResource(tenant, run.userId, "runs:manage_any")) {
      throw forbidden("You can only change runs you started.");
    }
    return run;
  };

  /**
   * A repeated Idempotency-Key returns the run it already created, so a client retry can never
   * start (and pay for) a second one.
   */
  const findReplay = async (tenant: TenantContext, key: string | undefined, matches: (run: NonNullable<Awaited<ReturnType<RunsRepository["find"]>>>) => boolean) => {
    if (!key) return null;
    const run = await repository.findByIdempotencyKey(tenant, key);
    if (run && !matches(run)) throw conflict("This Idempotency-Key was already used for a different run.");
    return run;
  };

  app.post("/runs", { config: { permission: "runs:create" } }, async (request, reply) => {
    const body = createRunSchema.parse(request.body);
    const key = idempotencyKeySchema.parse(request.headers["idempotency-key"]);
    const matches = (run: { source: { type: string; id: string } }) =>
      run.source.type === body.sourceType && run.source.id === body.sourceId;
    const replay = await findReplay(request.tenant, key, matches);
    if (replay) return reply.code(200).send(replay);
    const rerunOf = body.rerunOf ?? undefined;
    if (rerunOf) await findRun(request.tenant, rerunOf);

    const source = await findSource(config, request.tenant, body.sourceType, body.sourceId);
    if (!source)
      throw notFound(body.sourceType === "agent" ? "Agent" : "Workflow");

    await assertCredits(config, request.tenant, body.sourceType);

    const run = await repository.create(request.tenant, {
      ...body,
      sourceName: source.name,
      rerunOf,
      idempotencyKey: key,
    });
    if (!run) return reply.code(200).send(await findReplay(request.tenant, key, matches));
    await redis.rpush(queueKey, run.id);
    request.log.info({ runId: run.id, runTraceId: traceIdForRun(run.id) }, "run queued");
    return reply.code(201).send(run);
  });

  app.get("/runs", { config: { permission: "runs:read" } }, async (request) => {
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(200),
      before: z.string().datetime().optional(),
    }).parse(request.query);
    return repository.list(request.tenant, query.limit, query.before);
  });

  app.get("/runs/:id/nodes", { config: { permission: "runs:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    await findRun(request.tenant, id);
    return repository.nodeRuns(id);
  });

  app.get("/runs/:id/children", { config: { permission: "runs:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    await findRun(request.tenant, id);
    return repository.children(request.tenant, id);
  });

  app.get("/runs/:id", { config: { permission: "runs:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    return findRun(request.tenant, id);
  });

  app.post("/runs/:id/cancel", { config: { permission: "runs:create" } }, async (request) => {
    const { id } = ids.parse(request.params);
    const existing = await findManageableRun(request.tenant, id);
    if (!["queued", "running", "waiting", "waiting_approval"].includes(existing.status)) {
      throw conflict("Only unfinished runs can be cancelled.");
    }
    return (await repository.cancel(request.tenant, id))!;
  });

  app.post("/runs/:id/retry", { config: { permission: "runs:create" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    const retry = retrySchema.parse(request.body);
    const key = idempotencyKeySchema.parse(request.headers["idempotency-key"]);
    const matches = (run: { rerunOf?: string }) => run.rerunOf === id;
    const replay = await findReplay(request.tenant, key, matches);
    if (replay) return reply.code(200).send(replay);
    const original = await findRun(request.tenant, id);
    if (!["failed", "cancelled", "completed"].includes(original.status)) {
      throw conflict("Only finished runs can be retried.");
    }

    await assertCredits(config, request.tenant, original.source.type);

    const rerun = await repository.create(request.tenant, {
      sourceType: original.source.type,
      sourceId: original.source.id,
      sourceName: original.source.name,
      trigger: "rerun",
      input: original.input,
      // A rerun must not gain tools, or move to another version.
      agentVersion: original.agentVersion,
      disableTools: original.toolsDisabled,
      timeoutMs: retry.timeoutMs ?? original.timeoutMs,
      maxAttempts: retry.maxAttempts ?? original.maxAttempts,
      rerunOf: id,
      idempotencyKey: key,
    });
    if (!rerun) return reply.code(200).send(await findReplay(request.tenant, key, matches));
    await redis.rpush(queueKey, rerun.id);
    request.log.info({ runId: rerun.id, runTraceId: traceIdForRun(rerun.id), rerunOf: id }, "run queued");
    return reply.code(201).send(rerun);
  });

  app.post("/runs/:id/logs", { config: { permission: "runs:create" } }, async (request, reply) => {
    const { id } = ids.parse(request.params);
    await findManageableRun(request.tenant, id);
    const body = logSchema.parse(request.body);
    const atMs = await repository.addLog(
      id,
      body.level,
      body.message,
      body.stepId,
    );
    return reply.code(201).send({ runId: id, atMs, ...body });
  });

  app.get("/runs/:id/logs", { config: { permission: "runs:read" } }, async (request) => {
    const { id } = ids.parse(request.params);
    await findRun(request.tenant, id);
    return repository.logs(id);
  });
}

/**
 * Refuses a run the organization cannot pay for, while the caller is still there to be told.
 * Nothing is charged here: the worker charges when the run starts, and its check is authoritative.
 */
async function assertCredits(config: Config, scope: TenantScope, sourceType: "agent" | "workflow") {
  const response = await fetch(
    `${config.AUTH_SERVICE_URL.replace(/\/$/, "")}/internal/usage/${scope.organizationId}`,
    { headers: internalHeaders(config.INTERNAL_API_TOKEN), signal: AbortSignal.timeout(5000) },
  );
  if (!response.ok) throw new AppError(503, "SERVICE_UNAVAILABLE", "Usage metering is temporarily unavailable.");
  const account = (await response.json()) as { balance_credits: number; period_end: string } | null;
  const price = CREDIT_PRICING[`${sourceType}_execution`];
  // A finished period is renewed by the charge itself, so its old balance says nothing.
  if (account && new Date(account.period_end) > new Date() && account.balance_credits < price) {
    throw new AppError(402, "PAYMENT_REQUIRED", "Organization credit balance is insufficient.");
  }
}

/** Asks the owning service for the agent or workflow, limited to the caller's workspace. */
async function findSource(
  config: Config,
  scope: TenantScope,
  sourceType: "agent" | "workflow",
  sourceId: string,
) {
  const base =
    sourceType === "agent"
      ? config.AGENT_SERVICE_URL
      : config.WORKFLOW_SERVICE_URL;
  const response = await fetch(
    `${base.replace(/\/$/, "")}/internal/${sourceType}s/${sourceId}/lookup`,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...internalHeaders(config.INTERNAL_API_TOKEN) },
      body: JSON.stringify({
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
      }),
    },
  );
  if (response.status === 404) return null;
  if (!response.ok)
    throw new Error(`Source lookup returned ${response.status}`);
  return (await response.json()) as { name: string };
}
