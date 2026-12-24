import type { PublicUser } from "@agentflow/types";
import type { Pool } from "@agentflow/db";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { unauthenticated } from "../../errors.js";
import type { AuthService } from "../auth/auth.service.js";
import { readSessionToken } from "../sessions/session-cookie.js";
import type { SubscriptionsService } from "./subscriptions.service.js";
import type { createMeteringService } from "./metering.service.js";
import { findRole } from "../organizations/organizations.repository.js";
import { AppError } from "../../errors.js";

type Options = { auth: AuthService; subscriptions: SubscriptionsService; metering: ReturnType<typeof createMeteringService>; db: Pool };

const orgParams = z.object({ orgId: z.uuid() });
const changeSchema = z.object({
  planCode: z.enum(["free", "starter", "pro", "business", "enterprise"]),
  interval: z.enum(["monthly", "yearly"]).default("monthly"),
});
const checkoutSchema = z.object({
  planCode: z.string().min(1).max(50),
  interval: z.enum(["monthly", "yearly"]).default("monthly"),
  country: z.string().length(2).optional(),
  expectedAmountMinor: z.number().int().nonnegative().optional(),
});
const razorpayVerifySchema = z.object({
  subscriptionId: z.string().min(1),
  paymentId: z.string().min(1),
  signature: z.string().min(1),
});

/** Public: the pricing page is read before anyone signs up. */
export const planRoutes: FastifyPluginAsync<{ subscriptions: SubscriptionsService }> = async (app, { subscriptions }) => {
  app.get("/subscriptions/plans", async (request) => {
    const { country } = z.object({ country: z.string().length(2).toUpperCase().optional() }).parse(request.query);
    return subscriptions.plans(country);
  });
};

export const subscriptionRoutes: FastifyPluginAsync<Options> = async (app, { auth, subscriptions, metering, db }) => {
  const users = new WeakMap<FastifyRequest, PublicUser>();
  app.addHook("onRequest", async (request) => {
    const current = await auth.authenticate(readSessionToken(request));
    if (!current) throw unauthenticated();
    users.set(request, current.user);
  });
  const userOf = (request: FastifyRequest) => users.get(request)!;

  app.get("/subscriptions/organizations/:orgId", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return subscriptions.current(userOf(request).id, orgId);
  });
  app.get("/subscriptions/organizations/:orgId/entitlements", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return subscriptions.entitlements(userOf(request).id, orgId);
  });
  app.post("/subscriptions/organizations/:orgId", async (request, reply) => {
    const { orgId } = orgParams.parse(request.params);
    const input = changeSchema.parse(request.body);
    return reply.code(200).send(await subscriptions.change(userOf(request).id, orgId, input.planCode, input.interval));
  });
  app.post("/subscriptions/organizations/:orgId/cancel", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return subscriptions.cancel(userOf(request).id, orgId);
  });
  app.post("/subscriptions/organizations/:orgId/reactivate", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return subscriptions.reactivate(userOf(request).id, orgId);
  });
  app.post("/subscriptions/organizations/:orgId/checkout", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return subscriptions.checkout(userOf(request).id, orgId, checkoutSchema.parse(request.body));
  });
  app.post("/subscriptions/organizations/:orgId/payments/razorpay/verify", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return subscriptions.verifyRazorpay(userOf(request).id, orgId, razorpayVerifySchema.parse(request.body));
  });
  app.post("/subscriptions/organizations/:orgId/payments/stripe/verify", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    const { sessionId } = z.object({ sessionId: z.string().min(1) }).parse(request.body);
    return subscriptions.verifyStripe(userOf(request).id, orgId, sessionId);
  });
  app.get("/subscriptions/organizations/:orgId/payments", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return subscriptions.history(userOf(request).id, orgId);
  });
  app.post("/subscriptions/organizations/:orgId/payments/:paymentId/refunds", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    const { paymentId } = z.object({ paymentId: z.uuid() }).parse(request.params);
    const { amountMinor } = z.object({ amountMinor: z.number().int().positive().optional() }).parse(request.body ?? {});
    return subscriptions.refund(userOf(request).id, orgId, paymentId, amountMinor);
  });
  app.get("/subscriptions/organizations/:orgId/usage", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    if (!await findRole(db, orgId, userOf(request).id)) throw new AppError(404,"NOT_FOUND","Organization not found.");
    return metering.account(orgId);
  });
  app.get("/subscriptions/organizations/:orgId/usage/history", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    if (!await findRole(db, orgId, userOf(request).id)) throw new AppError(404,"NOT_FOUND","Organization not found.");
    return metering.history(orgId);
  });
  app.get("/subscriptions/organizations/:orgId/billing-details", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return subscriptions.billingDetails(userOf(request).id, orgId);
  });
  app.put("/subscriptions/organizations/:orgId/billing-details", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    const input = z.object({
      billingEmail: z.preprocess(
        (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
        z.email().optional(),
      ),
      company: z.string().max(200).optional(),
      address: z.string().max(1000).optional(),
      taxId: z.string().max(100).optional(),
      countryCode: z.string().length(2).optional(),
      region: z.string().max(100).optional(),
      postalCode: z.string().max(20).optional(),
      timezone: z.string().max(100).optional(),
      locale: z.string().max(35).optional(),
      currency: z.enum(["USD", "INR"]).optional(),
    }).parse(request.body);
    return subscriptions.saveBillingDetails(userOf(request).id, orgId, input);
  });
  app.get("/subscriptions/organizations/:orgId/payment-methods", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return subscriptions.paymentMethods(userOf(request).id, orgId);
  });
  app.post("/subscriptions/organizations/:orgId/payment-methods/stripe/setup", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    return subscriptions.createStripePaymentMethodSetup(userOf(request).id, orgId);
  });
  app.post("/subscriptions/organizations/:orgId/payment-methods/stripe/verify", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    const { setupIntentId } = z.object({ setupIntentId: z.string().min(1) }).parse(request.body);
    return subscriptions.verifyStripePaymentMethod(userOf(request).id, orgId, setupIntentId);
  });
  app.delete("/subscriptions/organizations/:orgId/payment-methods/:methodId", async (request, reply) => {
    const { orgId } = orgParams.parse(request.params);
    const { methodId } = z.object({ methodId: z.uuid() }).parse(request.params);
    await subscriptions.removePaymentMethod(userOf(request).id, orgId, methodId);
    return reply.code(204).send();
  });
  app.post("/subscriptions/organizations/:orgId/payment-methods/:methodId/default", async (request) => {
    const { orgId } = orgParams.parse(request.params);
    const { methodId } = z.object({ methodId: z.uuid() }).parse(request.params);
    return subscriptions.setDefaultPaymentMethod(userOf(request).id, orgId, methodId);
  });
  app.get("/subscriptions/organizations/:orgId/invoices/:invoiceId/download", async (request, reply) => {
    const { orgId, invoiceId } = z.object({ orgId: z.uuid(), invoiceId: z.uuid() }).parse(request.params);
    const invoice = await subscriptions.invoice(userOf(request).id, orgId, invoiceId);
    if (!invoice) throw new AppError(404, "NOT_FOUND", "Invoice not found.");
    reply.header("content-type", "text/html; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="${invoice.invoice_number}.html"`);
    return `<!doctype html><html><body><h1>Invoice ${invoice.invoice_number}</h1><p>${invoice.organization_name}</p><p>Amount: ${invoice.currency} ${(invoice.amount_minor / 100).toFixed(2)}</p><p>Status: ${invoice.status}</p><p>Issued: ${invoice.issued_at}</p></body></html>`;
  });
};
