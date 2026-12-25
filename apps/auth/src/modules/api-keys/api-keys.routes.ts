import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { unauthenticated } from "../../errors.js";
import type { AuthService } from "../auth/auth.service.js";
import { readSessionToken } from "../sessions/session-cookie.js";
import { createApiKeySchema } from "./api-keys.schemas.js";
import type { ApiKeysService } from "./api-keys.service.js";

type Options = { auth: AuthService; apiKeys: ApiKeysService };

const scopeParams = z.object({ orgId: z.uuid(), workspaceId: z.uuid() });
const keyParams = scopeParams.extend({ keyId: z.uuid() });
const base = "/organizations/:orgId/workspaces/:workspaceId/api-keys";

/** Key management for signed-in people. Session cookie only: a key can never create or revoke keys. */
export const apiKeyRoutes: FastifyPluginAsync<Options> = async (app, { auth, apiKeys }) => {
  const userId = async (request: FastifyRequest) => {
    const current = await auth.authenticate(readSessionToken(request));
    if (!current) throw unauthenticated();
    return current.user.id;
  };
  const scopeOf = ({ orgId, workspaceId }: z.output<typeof scopeParams>) => ({ organizationId: orgId, workspaceId });

  app.get(base, async (request) => {
    const user = await userId(request);
    return apiKeys.list(user, scopeOf(scopeParams.parse(request.params)));
  });

  app.post(base, { config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    const user = await userId(request);
    const scope = scopeOf(scopeParams.parse(request.params));
    const created = await apiKeys.create(user, scope, createApiKeySchema.parse(request.body));
    // The secret is in this body: nothing between us and the browser may keep a copy.
    return reply.code(201).header("cache-control", "no-store").send(created);
  });

  app.delete(`${base}/:keyId`, async (request, reply) => {
    const user = await userId(request);
    const params = keyParams.parse(request.params);
    await apiKeys.revoke(user, scopeOf(params), params.keyId);
    return reply.code(204).send();
  });
};
