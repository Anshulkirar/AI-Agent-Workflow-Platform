import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { AppError, notFound } from "../../errors.js";
import { sha256, verifySignature, type SecretBox } from "./signature.js";
import type { TriggersRepository } from "./triggers.repository.js";

type Options = { triggers: TriggersRepository; secrets: SecretBox };

const params = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{32}$/) });
const deliveryIdSchema = z.string().min(1).max(200).optional();

/**
 * Where outside systems call in. The request is authenticated by its signature, then only recorded:
 * the worker starts the run, so a slow or unavailable execution service never loses a delivery.
 */
export const webhookRoutes: FastifyPluginAsync<Options> = async (app, { triggers, secrets }) => {
  // The signature covers the exact bytes sent, so nothing may parse the body first.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  app.post("/hooks/:token", { config: { anonymous: true } }, async (request, reply) => {
    const parsed = params.safeParse(request.params);
    const trigger = parsed.success ? await triggers.findWebhook(parsed.data.token) : null;
    if (!trigger) throw notFound("Webhook");

    const header = (name: string) => {
      const value = request.headers[name];
      return typeof value === "string" ? value : "";
    };
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const signature = header("x-agentflow-signature");
    const timestamp = header("x-agentflow-timestamp");
    if (!verifySignature(secrets.open(trigger.webhook_secret), timestamp, signature, body)) {
      throw new AppError(401, "UNAUTHENTICATED", "Missing, invalid or expired webhook signature.");
    }
    // Checked after the signature, so only the real sender learns the webhook's state.
    if (!trigger.enabled) throw new AppError(409, "CONFLICT", "This webhook is disabled.");
    if (trigger.workflow_status !== "active") throw new AppError(409, "CONFLICT", "The workflow is not active.");

    let payload: unknown = trigger.input;
    if (body.length) {
      try {
        payload = JSON.parse(body.toString("utf8"));
      } catch {
        throw new AppError(400, "BAD_REQUEST", "The body must be JSON.");
      }
    }
    const event = await triggers.recordDelivery(trigger.id, {
      input: payload,
      deliveryId: deliveryIdSchema.parse(request.headers["x-agentflow-delivery"]) ?? null,
      signatureHash: sha256(`${timestamp}.${signature}`),
    });
    return reply.code(event.duplicate ? 200 : 202).send({ eventId: event.id, duplicate: event.duplicate });
  });
};
