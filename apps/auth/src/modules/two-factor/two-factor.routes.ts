import { isIP } from "node:net";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { Config } from "../../config.js";
import { unauthenticated } from "../../errors.js";
import type { AuthService } from "../auth/auth.service.js";
import { readSessionToken } from "../sessions/session-cookie.js";
import { codeSchema, reauthSchema, setupSchema } from "./two-factor.schemas.js";
import type { TwoFactorService } from "./two-factor.service.js";

type Options = { auth: AuthService; twoFactor: TwoFactorService; config: Config };

const context = (request: FastifyRequest) => ({
  ip: isIP(request.ip) ? request.ip : null,
  userAgent: request.headers["user-agent"]?.slice(0, 512) ?? null,
});

/** Managing 2FA for the signed-in user. Signing in with it is `POST /auth/login/2fa`. */
export const twoFactorRoutes: FastifyPluginAsync<Options> = async (app, { auth, twoFactor, config }) => {
  // Secrets and recovery codes pass through here.
  app.addHook("onSend", async (_request, reply) => {
    reply.header("cache-control", "no-store");
  });

  async function requireUser(request: FastifyRequest) {
    const current = await auth.authenticate(readSessionToken(request));
    if (!current) throw unauthenticated();
    return current;
  }

  const limited = {
    config: {
      rateLimit: {
        max: config.LOGIN_RATE_LIMIT,
        timeWindow: "15 minutes",
        hook: "preHandler" as const,
        keyGenerator: (request: FastifyRequest) => `${request.ip}:${readSessionToken(request) ?? ""}`,
      },
    },
  };

  app.get("/", async (request) => twoFactor.status((await requireUser(request)).user.id));

  app.post("/setup", limited, async (request) => {
    const { user } = await requireUser(request);
    const { password } = setupSchema.parse(request.body);
    return twoFactor.beginSetup(user, password, context(request));
  });

  app.post("/enable", limited, async (request) => {
    const { user, sessionId } = await requireUser(request);
    const { code } = codeSchema.parse(request.body);
    return { recoveryCodes: await twoFactor.enable(user.id, sessionId, code, context(request)) };
  });

  app.post("/disable", limited, async (request, reply) => {
    const { user } = await requireUser(request);
    const { password, ...proof } = reauthSchema.parse(request.body);
    await twoFactor.disable(user.id, password, proof, context(request));
    return reply.code(204).send();
  });

  app.post("/recovery-codes", limited, async (request) => {
    const { user } = await requireUser(request);
    const { password, ...proof } = reauthSchema.parse(request.body);
    return { recoveryCodes: await twoFactor.regenerateRecoveryCodes(user.id, password, proof, context(request)) };
  });
};
