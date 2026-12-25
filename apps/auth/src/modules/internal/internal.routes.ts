import type { Pool } from "@agentflow/db";
import { APPROVER_ROLES, approverRoles, type SessionVerification } from "@agentflow/types";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { AppError, unauthenticated } from "../../errors.js";
import type { AuthService } from "../auth/auth.service.js";
import type { OrganizationsService } from "../organizations/organizations.service.js";
import type { PasswordResetService } from "../password-reset/password-reset.service.js";
import { effectivePlan } from "../subscriptions/allowance.js";
import { priceLlmCall } from "../subscriptions/llm-pricing.js";
import type { createMeteringService } from "../subscriptions/metering.service.js";

const verifySchema = z.object({ token: z.string().max(256) });

const membershipSchema = z.object({
  userId: z.uuid(),
  organizationId: z.uuid().optional(),
  workspaceId: z.uuid().optional(),
});

/**
 * Service-to-service API. Requires INTERNAL_API_TOKEN, and the gateway never routes /internal/*;
 * other services ask "who is this token?" here instead of reading the sessions table.
 */
type Options = {
  auth: AuthService;
  organizations: OrganizationsService;
  metering: ReturnType<typeof createMeteringService>;
  passwordReset: PasswordResetService;
  db: Pool;
};

export const internalRoutes: FastifyPluginAsync<Options> = async (app, { auth, organizations, metering, passwordReset, db }) => {
  // The worker asks for this as it sends the email, so the token is never queued or stored.
  app.post("/password-resets/:id/link", async (request) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const resetUrl = await passwordReset.issueLink(id);
    if (!resetUrl) throw new AppError(404, "NOT_FOUND", "This reset request is no longer valid.");
    return { resetUrl };
  });

  // Queues one email per member who may decide. Repeats are ignored, so the worker can retry.
  app.post("/notifications/approval", async (request, reply) => {
    const input = z.object({
      approvalId: z.uuid(),
      organizationId: z.guid(),
      approverRole: z.enum(APPROVER_ROLES),
      excludeUserId: z.guid().optional(),
      workflow: z.string().max(200),
      url: z.url().max(500),
    }).parse(request.body);
    await db.query(
      `INSERT INTO notification_outbox (dedupe_key, recipient_email, recipient_name, template, subject, variables)
       SELECT 'approval:' || $2::text, u.email, u.name, 'approval_requested', 'A workflow is waiting for your approval', $3::jsonb
       FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.organization_id = $1 AND m.role = ANY($4::text[]) AND u.suspended_at IS NULL
         AND ($5::uuid IS NULL OR u.id <> $5)
       ON CONFLICT (recipient_email, dedupe_key) DO NOTHING`,
      [input.organizationId, input.approvalId, JSON.stringify({ workflow: input.workflow, url: input.url }),
        approverRoles(input.approverRole), input.excludeUserId ?? null],
    );
    return reply.code(204).send();
  });

  // "May this user act in this workspace, and with what role?" Asked by every data-owning service.
  app.post("/memberships/resolve", async (request) => {
    const { userId, organizationId, workspaceId } = membershipSchema.parse(request.body);
    const membership = await organizations.resolveMembership(userId, organizationId, workspaceId);
    if (!membership) throw new AppError(403, "FORBIDDEN", "Not a member of this workspace.");
    return membership;
  });

  // What the organization's plan allows right now. Asked before anything is created or grown.
  app.get("/entitlements/:organizationId", async (request) => {
    const { organizationId } = z.object({ organizationId: z.uuid() }).parse(request.params);
    const plan = await effectivePlan(db, organizationId);
    if (!plan) throw new AppError(404, "NOT_FOUND", "Organization not found.");
    return { planCode: plan.code, planName: plan.name, entitlements: plan.entitlements };
  });

  app.post("/sessions/verify", async (request) => {
    const { token } = verifySchema.parse(request.body);
    const current = await auth.authenticate(token);
    if (!current) throw unauthenticated();
    return {
      userId: current.user.id,
      sessionId: current.sessionId,
      role: current.user.role,
    } satisfies SessionVerification;
  });

  app.post("/usage/deduct", async (request) => {
    const input = z.object({
      organizationId: z.uuid(),
      workspaceId: z.uuid().optional(),
      idempotencyKey: z.string().min(1).max(200),
      category: z.enum(["workflow_execution","ai_tokens","agent_execution","tool_call","knowledge_storage","document_processing","api_request","credit_purchase","credit_adjustment"]),
      credits: z.number().int().positive(),
      description: z.string().max(500).optional(),
      metadata: z.unknown().optional(),
    }).parse(request.body);
    return metering.deduct(input.organizationId, input.idempotencyKey, input.category, input.credits, input.description, input.metadata, input.workspaceId);
  });

  // One model call. The price is decided here; the caller only says what was used.
  app.post("/usage/llm", async (request) => {
    const input = z.object({
      organizationId: z.uuid(),
      workspaceId: z.uuid(),
      runId: z.uuid(),
      stepId: z.string().min(1).max(100),
      provider: z.enum(["anthropic", "openai"]),
      model: z.string().min(1).max(100),
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
    }).parse(request.body);
    const { organizationId, workspaceId, runId, stepId, provider, model, inputTokens, outputTokens } = input;
    const price = priceLlmCall(provider, model, inputTokens, outputTokens);
    return metering.deduct(
      organizationId,
      `llm:${runId}:${stepId}`,
      "ai_tokens",
      price.credits,
      `${model}: ${inputTokens} input, ${outputTokens} output tokens`,
      { runId, stepId, provider, model, inputTokens, outputTokens, price },
      workspaceId,
      true,
    );
  });

  app.post("/usage/credits", async (request) => {
    const input = z.object({
      organizationId: z.uuid(),
      credits: z.number().int().positive(),
      paymentId: z.string().optional(),
      metadata: z.unknown().optional(),
    }).parse(request.body);
    return metering.addCredits(input.organizationId, input.credits, input.paymentId, input.metadata);
  });

  app.get("/usage/:organizationId", async (request) => {
    const { organizationId } = z.object({ organizationId: z.uuid() }).parse(request.params);
    return metering.account(organizationId);
  });

  app.get("/usage/:organizationId/history", async (request) => {
    const { organizationId } = z.object({ organizationId: z.uuid() }).parse(request.params);
    return metering.history(organizationId);
  });
};
