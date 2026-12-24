import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { withTransaction, type Pool, type Queryable } from "@agentflow/db";
import type { FastifyPluginAsync } from "fastify";
import type { Config } from "../../config.js";
import type { RazorpayEvent, StripeEvent } from "./recurring-events.js";
import { cancelSuperseded, handleRazorpaySubscriptionEvent, handleStripeSubscriptionEvent } from "./recurring-events.js";
import * as repository from "./subscriptions.repository.js";

type Options = { db: Pool; config: Config };

function validHexHmac(payload: Buffer, secret: string, signature: string) {
  const actual = createHmac("sha256", secret).update(payload).digest();
  const supplied = Buffer.from(signature, "hex");
  return supplied.length === actual.length && timingSafeEqual(supplied, actual);
}

const STRIPE_TOLERANCE_SECONDS = 300;

function validStripeSignature(payload: Buffer, secret: string, header: string) {
  const parts = header.split(",").map((part) => part.split("=", 2));
  const timestamp = parts.find(([key]) => key === "t")?.[1];
  // Old signatures are refused so a captured request cannot be replayed later.
  if (!timestamp || !(Math.abs(Date.now() / 1000 - Number(timestamp)) <= STRIPE_TOLERANCE_SECONDS)) return false;
  const actual = createHmac("sha256", secret).update(`${timestamp}.`).update(payload).digest();
  return parts.some(([key, value]) => {
    const supplied = Buffer.from(value ?? "", "hex");
    return key === "v1" && supplied.length === actual.length && timingSafeEqual(supplied, actual);
  });
}

export const paymentWebhookRoutes: FastifyPluginAsync<Options> = async (app, { db, config }) => {
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body: Buffer, done) => done(null, body));

  /**
   * Runs `work` once per event. The claim and its effects commit together, so a failure leaves the
   * event open for the provider's retry and a duplicate delivery does nothing.
   */
  async function processOnce(provider: string, eventId: string, eventType: string, raw: Buffer, work: (tx: Queryable) => Promise<void>) {
    const payloadHash = createHash("sha256").update(raw).digest("hex");
    try {
      await withTransaction(db, async (tx) => {
        if (!await repository.webhookReceived(tx, provider, eventId, eventType, payloadHash)) return;
        await work(tx);
        await repository.webhookProcessed(tx, provider, eventId);
      });
    } catch (error) {
      if (await repository.webhookReceived(db, provider, eventId, eventType, payloadHash)) {
        await repository.webhookProcessed(db, provider, eventId, error instanceof Error ? error.message : "Webhook processing failed");
      }
      throw error;
    }
  }

  app.post("/razorpay", async (request, reply) => {
    const raw = request.body as Buffer;
    const signature = request.headers["x-razorpay-signature"];
    if (
      typeof signature !== "string" ||
      !config.RAZORPAY_WEBHOOK_SECRET ||
      !validHexHmac(raw, config.RAZORPAY_WEBHOOK_SECRET, signature)
    ) {
      return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Invalid webhook signature." } });
    }
    const event = JSON.parse(raw.toString("utf8")) as {
      event: string;
      payload?: { payment?: { entity?: { id: string; order_id: string; amount: number; currency: string; status: string } } };
    };
    const payment = event.payload?.payment?.entity;
    if (event.event.startsWith("subscription.")) {
      const subscription = (event as RazorpayEvent).payload.subscription!.entity;
      // Built only from signed fields. The same event resent gets the same key.
      const key = `${event.event}:${subscription.id}:${payment?.id ?? (event as RazorpayEvent).created_at}`;
      let organizationId: string | undefined;
      await processOnce("razorpay", key, event.event, raw, async (tx) => {
        organizationId = await handleRazorpaySubscriptionEvent(tx, event as RazorpayEvent, app.log);
      });
      if (organizationId) await cancelSuperseded(db, config, organizationId, app.log);
      return { received: true };
    }
    // Keyed by type and payment (both signed): "authorized" must not swallow the later "captured".
    const eventId = payment ? `${event.event}:${payment.id}` : createHash("sha256").update(raw).digest("hex");
    await processOnce("razorpay", eventId, event.event, raw, async (tx) => {
      if (!payment?.order_id) return;
      const attempt = await repository.findAttemptByOrder(tx, "", "razorpay", payment.order_id);
      if (!attempt) return;
      if (event.event === "payment.failed") {
        await repository.markPaymentFailure(tx, attempt.organization_id, attempt.id);
      }
      if (
        event.event === "payment.captured" && payment.status === "captured" &&
        payment.amount === attempt.amount_minor && payment.currency === attempt.currency
      ) {
        await repository.recordSuccessfulPayment(tx, {
          attemptId: attempt.id,
          organizationId: attempt.organization_id,
          planCode: attempt.plan_code,
          interval: attempt.interval,
          provider: "razorpay",
          providerPaymentId: payment.id,
          amountMinor: payment.amount,
          currency: payment.currency,
          rawPayload: event,
        });
      }
    });
    return { received: true };
  });

  app.post("/stripe", async (request, reply) => {
    const raw = request.body as Buffer;
    const signature = request.headers["stripe-signature"];
    if (
      typeof signature !== "string" ||
      !config.STRIPE_WEBHOOK_SECRET ||
      !validStripeSignature(raw, config.STRIPE_WEBHOOK_SECRET, signature)
    ) {
      return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Invalid webhook signature." } });
    }
    const event = JSON.parse(raw.toString("utf8")) as {
      id: string;
      type: string;
      data: { object: { id: string; payment_status?: string; payment_intent?: string; amount_total?: number; currency?: string; metadata?: Record<string, string> } };
    };
    let organizationId: string | undefined;
    await processOnce("stripe", event.id, event.type, raw, async (tx) => {
      organizationId = await handleStripeSubscriptionEvent(tx, event as unknown as StripeEvent, app.log);
      if (organizationId) return;
      // Anything else is a one-off checkout created before subscriptions.
      const object = event.data.object;
      const attempt = await repository.findAttemptByOrder(tx, "", "stripe", object.id);
      if (!attempt) return;
      if (event.type === "checkout.session.async_payment_failed") {
        await repository.markPaymentFailure(tx, attempt.organization_id, attempt.id);
      }
      // A completed but unpaid session is still pending; async_payment_succeeded or _failed follows.
      if (
        (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") &&
        object.payment_status === "paid" && object.payment_intent &&
        object.metadata?.organization_id === attempt.organization_id &&
        object.metadata.plan_code === attempt.plan_code &&
        object.amount_total === attempt.amount_minor && object.currency?.toUpperCase() === attempt.currency
      ) {
        await repository.recordSuccessfulPayment(tx, {
          attemptId: attempt.id,
          organizationId: attempt.organization_id,
          planCode: attempt.plan_code,
          interval: attempt.interval,
          provider: "stripe",
          providerPaymentId: object.payment_intent,
          amountMinor: object.amount_total,
          currency: attempt.currency,
          rawPayload: event,
        });
      }
    });
    if (organizationId) await cancelSuperseded(db, config, organizationId, app.log);
    return { received: true };
  });
};
