import type { TenantContext, TriggerWithSecret } from "@agentflow/types";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { notFound } from "../../errors.js";
import type { WorkflowsRepository } from "../workflows/workflows.repository.js";
import { newWebhookSecret, newWebhookToken, type SecretBox } from "./signature.js";
import type { TriggersRepository } from "./triggers.repository.js";
import { createTriggerSchema, nextRunOf, updateTriggerSchema } from "./triggers.schemas.js";

const workflowParams = z.object({ id: z.uuid() });
const triggerParams = workflowParams.extend({ triggerId: z.uuid() });
const base = "/workflows/:id/triggers";

/** Trigger management. A trigger is only reachable through a workflow in the caller's workspace. */
export function triggerRoutes(
  app: FastifyInstance,
  workflows: WorkflowsRepository,
  triggers: TriggersRepository,
  secrets: SecretBox,
) {
  const read = { config: { permission: "workflows:read" } } as const;
  const write = { config: { permission: "workflows:write" } } as const;

  const workflowOf = async (tenant: TenantContext, id: string) => {
    if (!(await workflows.find(tenant, id))) throw notFound("Workflow");
  };
  const triggerOf = async (tenant: TenantContext, params: unknown) => {
    const { id, triggerId } = triggerParams.parse(params);
    const trigger = await triggers.find(tenant, id, triggerId);
    if (!trigger) throw notFound("Trigger");
    return trigger;
  };

  app.get(base, read, async (request) => {
    const { id } = workflowParams.parse(request.params);
    await workflowOf(request.tenant, id);
    return triggers.list(request.tenant, id);
  });

  app.post(base, write, async (request, reply) => {
    const { id } = workflowParams.parse(request.params);
    await workflowOf(request.tenant, id);
    const body = createTriggerSchema.parse(request.body);
    const secret = body.type === "webhook" ? newWebhookSecret() : undefined;
    const trigger = await triggers.create(request.tenant, id, {
      type: body.type,
      name: body.name,
      enabled: body.enabled,
      input: body.input,
      ...(body.type === "schedule"
        ? {
            cron: body.cron,
            timezone: body.timezone,
            nextRunAt: nextRunOf(body.cron, body.timezone),
            webhookToken: null,
            webhookSecret: null,
          }
        : {
            cron: null,
            timezone: null,
            nextRunAt: null,
            webhookToken: newWebhookToken(),
            webhookSecret: secrets.seal(secret!),
          }),
    });
    reply.code(201).header("cache-control", "no-store");
    return { ...trigger, ...(secret && { secret }) } satisfies TriggerWithSecret;
  });

  app.patch(`${base}/:triggerId`, write, async (request) => {
    const current = await triggerOf(request.tenant, request.params);
    const patch = updateTriggerSchema.parse(request.body);
    const next = {
      name: patch.name ?? current.name,
      enabled: patch.enabled ?? current.enabled,
      input: patch.input ?? current.input,
      cron: current.type === "schedule" ? (patch.cron ?? current.cron) : null,
      timezone: current.type === "schedule" ? (patch.timezone ?? current.timezone) : null,
    };
    // Recomputed from now whenever the timing changes or the schedule is switched back on, so it
    // never "catches up" on the time it was off. Otherwise the pending occurrence is left alone.
    const retimed =
      next.cron !== current.cron || next.timezone !== current.timezone || (next.enabled && !current.enabled);
    const nextRunAt =
      current.type !== "schedule"
        ? null
        : retimed
          ? nextRunOf(next.cron!, next.timezone!)
          : current.nextRunAt
            ? new Date(current.nextRunAt)
            : null;
    const updated = await triggers.update(current.id, { ...next, nextRunAt });
    if (!updated) throw notFound("Trigger");
    return updated;
  });

  app.delete(`${base}/:triggerId`, write, async (request, reply) => {
    const trigger = await triggerOf(request.tenant, request.params);
    await triggers.remove(trigger.id);
    return reply.code(204).send();
  });

  app.post(`${base}/:triggerId/rotate-secret`, write, async (request, reply) => {
    const trigger = await triggerOf(request.tenant, request.params);
    if (trigger.type !== "webhook") throw notFound("Webhook trigger");
    const secret = newWebhookSecret();
    await triggers.setSecret(trigger.id, secrets.seal(secret));
    reply.header("cache-control", "no-store");
    return { ...trigger, secret } satisfies TriggerWithSecret;
  });

  app.get(`${base}/:triggerId/events`, read, async (request) => {
    const trigger = await triggerOf(request.tenant, request.params);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) }).parse(request.query);
    return triggers.events(trigger.id, limit);
  });
}
