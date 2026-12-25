// Money back to customers. The amount is reserved in our database before the provider is called,
// so two administrators (or a retry) can never refund more than was paid.
import { withTransaction, type Pool, type Queryable } from "@agentflow/db";
import type { Config } from "../../config.js";
import { AppError } from "../../errors.js";
import { stripeIntentForInvoice } from "../subscriptions/provider-api.js";

type Outcome = { state: "succeeded" | "pending" | "failed"; providerRefundId?: string; raw: unknown };
type Payment = { id: string; organization_id: string; slug: string; provider: "stripe" | "razorpay"; provider_payment_id: string; amount_minor: number; currency: string; status: string };
export type RecordAudit = (tx: Queryable, action: string, organizationId: string, metadata: object) => Promise<void>;

/**
 * `refundId` is the provider's idempotency key, so sending the same request again cannot pay twice.
 * A refusal is "failed"; no answer (timeout, 5xx) is "pending", because the money may have moved.
 */
async function send(config: Config, payment: Payment, refundId: string, amountMinor: number): Promise<Outcome> {
  let url: string;
  let init: RequestInit;
  try {
    if (payment.provider === "stripe") {
      if (!config.STRIPE_SECRET_KEY) throw new AppError(503, "SERVICE_UNAVAILABLE", "Stripe is not configured.");
      // Subscription charges are recorded by invoice; refunds are made against its PaymentIntent.
      const intent = payment.provider_payment_id.startsWith("in_")
        ? await stripeIntentForInvoice(config, payment.provider_payment_id)
        : payment.provider_payment_id;
      url = "https://api.stripe.com/v1/refunds";
      init = {
        headers: {
          authorization: `Bearer ${config.STRIPE_SECRET_KEY}`,
          "content-type": "application/x-www-form-urlencoded",
          "idempotency-key": refundId,
        },
        body: new URLSearchParams({ payment_intent: intent, amount: String(amountMinor) }),
      };
    } else {
      if (!config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET) {
        throw new AppError(503, "SERVICE_UNAVAILABLE", "Razorpay is not configured.");
      }
      url = `https://api.razorpay.com/v1/payments/${encodeURIComponent(payment.provider_payment_id)}/refund`;
      init = {
        headers: {
          authorization: `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString("base64")}`,
          "content-type": "application/json",
          "x-refund-idempotency": refundId,
        },
        body: JSON.stringify({ amount: amountMinor }),
      };
    }
  } catch (error) {
    // Nothing was asked of the provider yet.
    return { state: "failed", raw: { message: (error as Error).message } };
  }

  try {
    const response = await fetch(url, { method: "POST", ...init, signal: AbortSignal.timeout(20_000) });
    const body = (await response.json()) as { id?: string; status?: string };
    if (response.ok && body.id) {
      const state = body.status === "succeeded" || body.status === "processed" ? "succeeded" : body.status === "failed" || body.status === "canceled" ? "failed" : "pending";
      return { state, providerRefundId: body.id, raw: body };
    }
    const refused = response.status >= 400 && response.status < 500 && response.status !== 409 && response.status !== 429;
    return { state: refused ? "failed" : "pending", raw: body };
  } catch (error) {
    return { state: "pending", raw: { message: (error as Error).message } };
  }
}

/** Money committed to refunds that haven't failed. */
async function refundedSoFar(tx: Queryable, paymentId: string, only?: "succeeded") {
  const { rows } = await tx.query<{ total: string }>(
    `SELECT COALESCE(sum(amount_minor), 0) AS total FROM refunds
     WHERE payment_id = $1 AND ${only ? "status = 'succeeded'" : "status <> 'failed'"}`,
    [paymentId],
  );
  return Number(rows[0]!.total);
}

const PAYMENT = `SELECT p.id, p.organization_id, o.slug, p.provider, p.provider_payment_id, p.amount_minor, p.currency, p.status
                 FROM payments p JOIN organizations o ON o.id = p.organization_id WHERE p.id = $1 FOR UPDATE OF p`;

async function settle(db: Pool, payment: Payment, refundId: string, outcome: Outcome, record: RecordAudit) {
  await withTransaction(db, async (tx) => {
    await tx.query(PAYMENT, [payment.id]);
    await tx.query(
      `UPDATE refunds SET status = $2, provider_refund_id = COALESCE($3, provider_refund_id), raw_payload = $4 WHERE id = $1`,
      [refundId, outcome.state, outcome.providerRefundId ?? null, JSON.stringify(outcome.raw)],
    );
    if ((await refundedSoFar(tx, payment.id, "succeeded")) >= payment.amount_minor) {
      await tx.query("UPDATE payments SET status = 'refunded' WHERE id = $1", [payment.id]);
    }
    await record(tx, `refund.${outcome.state}`, payment.organization_id, { refundId, providerRefundId: outcome.providerRefundId });
  });
  return { id: refundId, status: outcome.state };
}

export async function refundPayment(
  db: Pool,
  config: Config,
  paymentId: string,
  input: { amountMinor?: number | undefined; reason: string; confirm: string; requestKey: string; actorId: string },
  record: RecordAudit,
) {
  const reserved = await withTransaction(db, async (tx) => {
    const payment = (await tx.query<Payment>(PAYMENT, [paymentId])).rows[0];
    if (!payment) throw new AppError(404, "NOT_FOUND", "Payment not found.");

    // The same submission again (a double click or a client retry) reports the refund it made.
    const repeat = (
      await tx.query<{ id: string; payment_id: string; status: Outcome["state"] }>(
        "SELECT id, payment_id, status FROM refunds WHERE request_key = $1",
        [input.requestKey],
      )
    ).rows[0];
    if (repeat) {
      if (repeat.payment_id !== payment.id) throw new AppError(409, "CONFLICT", "This request key was already used.");
      return { repeat: { id: repeat.id, status: repeat.status } };
    }

    if (input.confirm !== payment.slug) {
      throw new AppError(400, "VALIDATION_ERROR", "Some fields are invalid.", [{ field: "confirm", message: `Type ${payment.slug} to confirm.` }]);
    }
    if (payment.status !== "succeeded") throw new AppError(409, "CONFLICT", "Only a successful payment can be refunded.");
    const remaining = payment.amount_minor - (await refundedSoFar(tx, payment.id));
    const amountMinor = input.amountMinor ?? remaining;
    if (amountMinor <= 0 || amountMinor > remaining) {
      throw new AppError(409, "CONFLICT", remaining > 0 ? `At most ${remaining / 100} ${payment.currency} can still be refunded.` : "Nothing is left to refund.");
    }
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO refunds (organization_id, payment_id, provider_refund_id, amount_minor, currency, status, request_key, reason, requested_by)
       VALUES ($1, $2, 'pending:' || gen_random_uuid(), $3, $4, 'pending', $5, $6, $7) RETURNING id`,
      [payment.organization_id, payment.id, amountMinor, payment.currency, input.requestKey, input.reason, input.actorId],
    );
    await record(tx, "refund.requested", payment.organization_id, { refundId: rows[0]!.id, paymentId: payment.id, amountMinor, currency: payment.currency, reason: input.reason });
    return { payment, refundId: rows[0]!.id, amountMinor };
  });
  if ("repeat" in reserved) return reserved.repeat!;
  const outcome = await send(config, reserved.payment, reserved.refundId, reserved.amountMinor);
  return settle(db, reserved.payment, reserved.refundId, outcome, record);
}

/** For a refund the provider never answered about. */
export async function retryRefund(db: Pool, config: Config, refundId: string, record: RecordAudit) {
  const { rows } = await db.query<{ payment_id: string; amount_minor: number; status: string; unanswered: boolean; fresh: boolean }>(
    `SELECT payment_id, amount_minor, status, provider_refund_id LIKE 'pending:%' AS unanswered,
            created_at > now() - interval '23 hours' AS fresh
     FROM refunds WHERE id = $1`,
    [refundId],
  );
  const refund = rows[0];
  if (!refund) throw new AppError(404, "NOT_FOUND", "Refund not found.");
  if (refund.status !== "pending" || !refund.unanswered) throw new AppError(409, "CONFLICT", "The provider already answered for this refund.");
  // Providers forget idempotency keys after about a day; sending it again then could pay twice.
  if (!refund.fresh) throw new AppError(409, "CONFLICT", "This request is too old to resend safely. Check it in the provider's dashboard.");
  const payment = (await db.query<Payment>(PAYMENT.replace(" FOR UPDATE OF p", ""), [refund.payment_id])).rows[0]!;
  await record(db, "refund.retried", payment.organization_id, { refundId });
  return settle(db, payment, refundId, await send(config, payment, refundId, refund.amount_minor), record);
}
