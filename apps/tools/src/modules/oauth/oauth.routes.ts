import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError } from "../../errors.js";
import type { OAuthService } from "./oauth.service.js";
import { ProviderError } from "./providers.js";

const params = z.object({ integrationId: z.string().max(100) });
const authorizeBody = z.strictObject({ scopes: z.array(z.string().max(100)).max(20).default([]) });
const completeBody = z.strictObject({ state: z.string().min(1).max(200), code: z.string().min(1).max(2000) });

/** A provider's refusal is not our crash: answer with its reason. */
const explain = (error: unknown): never => {
  throw error instanceof ProviderError ? new AppError(400, "BAD_REQUEST", error.message) : error;
};

export function oauthRoutes(app: FastifyInstance, oauth: OAuthService) {
  const manage = { config: { permission: "integrations:manage" } } as const;
  const base = "/tools/integrations";

  app.get(base, manage, async (request) => oauth.list(request.tenant));

  app.post(`${base}/:integrationId/authorize`, manage, async (request) => {
    const { integrationId } = params.parse(request.params);
    const { scopes } = authorizeBody.parse(request.body ?? {});
    return oauth.authorize(request.tenant, integrationId, scopes);
  });

  app.post(`${base}/callback`, manage, async (request) => {
    const { state, code } = completeBody.parse(request.body);
    return oauth.complete(request.tenant, state, code).catch(explain);
  });

  app.post(`${base}/:integrationId/test`, manage, async (request) => {
    const { integrationId } = params.parse(request.params);
    return oauth.test(request.tenant, integrationId);
  });

  app.delete(`${base}/:integrationId`, manage, async (request, reply) => {
    const { integrationId } = params.parse(request.params);
    await oauth.disconnect(request.tenant, integrationId);
    return reply.code(204).send();
  });
}
