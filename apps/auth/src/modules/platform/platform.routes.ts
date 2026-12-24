import { withTransaction, type Pool } from "@agentflow/db";
import type { PublicUser } from "@agentflow/types";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "../../config.js";
import { AppError, unauthenticated } from "../../errors.js";
import type { AuthService } from "../auth/auth.service.js";
import { readSessionToken } from "../sessions/session-cookie.js";
import * as repository from "./platform.repository.js";
import { syncAllowance } from "../subscriptions/allowance.js";
import { lockSubscription } from "../subscriptions/subscriptions.repository.js";

type Options = { db: Pool; auth: AuthService; config: Config };

export const platformRoutes: FastifyPluginAsync<Options> = async (app, { db, auth, config }) => {
  const users = new WeakMap<FastifyRequest, PublicUser>();
  app.addHook("onRequest", async (request) => {
    const current = await auth.authenticate(readSessionToken(request));
    if (!current) throw unauthenticated();
    if (config.BOOTSTRAP_ADMIN_EMAIL) await repository.bootstrapPlatformAdmin(db, config.BOOTSTRAP_ADMIN_EMAIL);
    if (!await repository.isPlatformAdmin(db, current.user.id)) {
      throw new AppError(403, "FORBIDDEN", "Platform administrator access required.");
    }
    users.set(request, current.user);
  });
  const actor = (request: FastifyRequest) => users.get(request)!;

  app.get("/platform/admin/overview", async () => {
    let gateway: "ok" | "degraded" | "unreachable";
    try {
      const response = await fetch(`${config.GATEWAY_SERVICE_URL.replace(/\/$/, "")}/ready`, { signal: AbortSignal.timeout(3000) });
      gateway = response.ok ? "ok" : "degraded";
    } catch {
      gateway = "unreachable";
    }
    const metrics = await repository.overview(db);
    let authDb: "ok" | "unreachable" = "ok";
    try {
      await db.query("SELECT 1");
    } catch {
      authDb = "unreachable";
    }
    return { ...metrics, systemHealth: { authDb, gateway } };
  });

  app.get("/platform/admin/users", async () => repository.users(db));
  app.get("/platform/admin/organizations", async () => repository.organizations(db));
  app.get("/platform/admin/audit", async () => repository.auditLogs(db));
  app.get("/platform/admin/plans", async () => {
    const { rows } = await db.query("SELECT code,name,description,monthly_cents,yearly_cents,trial_days,entitlements,active,sort_order FROM subscription_plans ORDER BY sort_order");
    return rows;
  });

  app.patch("/platform/admin/users/:userId", async (request) => {
    const { userId } = z.object({ userId: z.uuid() }).parse(request.params);
    const { suspended } = z.object({ suspended: z.boolean() }).parse(request.body);
    await repository.setUserSuspended(db, userId, suspended);
    await repository.audit(db, actor(request).id, suspended ? "user.suspended" : "user.reactivated", "user", userId);
    return { id: userId, suspended };
  });

  app.patch("/platform/admin/plans/:code", async (request) => {
    const { code } = z.object({ code: z.string().min(1).max(50) }).parse(request.params);
    const input = z.object({
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      monthlyCents: z.number().int().nonnegative().nullable().optional(),
      yearlyCents: z.number().int().nonnegative().nullable().optional(),
      active: z.boolean().optional(),
    }).parse(request.body);
    await repository.updatePlan(db, code, input);
    await repository.audit(db, actor(request).id, "plan.updated", "plan", code, input);
    return { code, ...input };
  });

  app.patch("/platform/admin/subscriptions/:organizationId", async (request) => {
    const { organizationId } = z.object({ organizationId: z.uuid() }).parse(request.params);
    const input = z.object({
      planCode: z.string().min(1).optional(),
      status: z.enum(["trialing","active","past_due","canceled","expired"]).optional(),
      interval: z.enum(["monthly","yearly"]).optional(),
    }).parse(request.body);
    await withTransaction(db, async (tx) => {
      await lockSubscription(tx, organizationId);
      await syncAllowance(tx, organizationId);
      await repository.updateSubscription(tx, organizationId, input);
      await syncAllowance(tx, organizationId);
      await repository.audit(tx, actor(request).id, "subscription.updated", "organization", organizationId, input);
    });
    return { organizationId, ...input };
  });
};
