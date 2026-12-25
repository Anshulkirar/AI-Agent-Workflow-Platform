import { isIP } from "node:net";
import { WORKSPACE_COOKIE_NAME, type PublicUser } from "@agentflow/types";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "../../config.js";
import { AppError, unauthenticated } from "../../errors.js";
import type { AuthService } from "../auth/auth.service.js";
import { readSessionToken, setSessionCookie } from "../sessions/session-cookie.js";
import { connectionSchema, domainSchema, startSchema } from "./sso.schemas.js";
import { STATE_TTL_SECONDS, type SsoService } from "./sso.service.js";

type Options = { auth: AuthService; sso: SsoService; config: Config };

const BROWSER_COOKIE = "af_sso";

const orgParams = z.object({ orgId: z.uuid() });
const domainParams = orgParams.extend({ domainId: z.uuid() });
const callbackQuery = z.object({
  state: z.string().max(256).optional(),
  code: z.string().max(4096).optional(),
  error: z.string().max(256).optional(),
});
const acsBody = z.object({ SAMLResponse: z.string().min(1), RelayState: z.string().max(256) });

const limit = (max: number) => ({ config: { rateLimit: { max, timeWindow: "15 minutes" } } });

/** Organization SSO settings (signed-in owners) and the sign-in endpoints (anyone). */
export const ssoRoutes: FastifyPluginAsync<Options> = async (app, { auth, sso, config }) => {
  const appUrl = config.APP_URL.replace(/\/$/, "");

  // --- Configuration ---

  await app.register(async (admin) => {
    const users = new WeakMap<FastifyRequest, PublicUser>();
    admin.addHook("onRequest", async (request) => {
      const current = await auth.authenticate(readSessionToken(request));
      if (!current) throw unauthenticated();
      users.set(request, current.user);
    });
    const userId = (request: FastifyRequest) => users.get(request)!.id;
    const org = (request: FastifyRequest) => orgParams.parse(request.params).orgId;
    const base = "/organizations/:orgId/sso";

    admin.get(base, async (request) => sso.settings(userId(request), org(request)));
    admin.put(base, limit(30), async (request) =>
      sso.save(userId(request), org(request), connectionSchema.parse(request.body)),
    );
    admin.delete(base, async (request, reply) => {
      await sso.remove(userId(request), org(request));
      return reply.code(204).send();
    });
    admin.post(`${base}/domains`, limit(30), async (request) =>
      sso.addDomain(userId(request), org(request), domainSchema.parse(request.body).domain),
    );
    admin.post(`${base}/domains/:domainId/verify`, limit(30), async (request) => {
      const { orgId, domainId } = domainParams.parse(request.params);
      return sso.verifyDomain(userId(request), orgId, domainId);
    });
    admin.delete(`${base}/domains/:domainId`, async (request) => {
      const { orgId, domainId } = domainParams.parse(request.params);
      return sso.removeDomain(userId(request), orgId, domainId);
    });
  });

  // --- Sign-in ---

  // Identity providers post SAML responses as an HTML form.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(body as string))),
  );

  const cookieOptions = { httpOnly: true, secure: config.COOKIE_SECURE, sameSite: "lax" as const, path: "/" };

  /** These are page navigations, so failures go back to the sign-in page, as a fixed code. */
  function failed(request: FastifyRequest, reply: FastifyReply, error: unknown) {
    request.log.warn({ err: error }, "SSO sign-in failed");
    const reason =
      (error as { reason?: string }).reason ??
      (error instanceof AppError && error.code === "PLAN_LIMIT_REACHED" ? "plan_limit" : "failed");
    return reply.redirect(`${appUrl}/login?sso_error=${reason}`, 303);
  }

  async function signIn(
    request: FastifyRequest,
    reply: FastifyReply,
    result: { userId: string; redirectPath: string; workspaceId: string | undefined },
  ) {
    const outcome = await auth.signInExternal(result.userId, readSessionToken(request), {
      ip: isIP(request.ip) ? request.ip : null,
      userAgent: request.headers["user-agent"]?.slice(0, 512) ?? null,
    });
    // Which workspace to show; readable by the web app and re-checked by every service.
    if (result.workspaceId) {
      reply.setCookie(WORKSPACE_COOKIE_NAME, result.workspaceId, {
        ...cookieOptions,
        httpOnly: false,
        maxAge: 31_536_000,
      });
    }
    if (outcome.challengeToken !== undefined) {
      // In the fragment, which browsers never send to a server, so it can't end up in logs.
      const next = encodeURIComponent(result.redirectPath);
      return reply.redirect(`${appUrl}/login?next=${next}#challenge=${outcome.challengeToken}`, 303);
    }
    setSessionCookie(reply, outcome.session, config);
    return reply.redirect(`${appUrl}${result.redirectPath}`, 303);
  }

  app.addHook("onSend", async (request, reply) => {
    if (request.url.startsWith("/auth/sso/")) reply.header("cache-control", "no-store");
  });

  app.post("/auth/sso/start", limit(20), async (request, reply) => {
    const { email, next } = startSchema.parse(request.body);
    const { url, browser } = await sso.start(email, next);
    reply.setCookie(BROWSER_COOKIE, browser, { ...cookieOptions, maxAge: STATE_TTL_SECONDS });
    return { url };
  });

  app.get("/auth/sso/oidc/callback", limit(30), async (request, reply) => {
    try {
      const { state, code, error } = callbackQuery.parse(request.query);
      if (error || !code) throw new Error(`identity provider returned ${error ?? "no code"}`);
      const result = await sso.completeOidc(state, request.cookies[BROWSER_COOKIE], code);
      reply.clearCookie(BROWSER_COOKIE, cookieOptions);
      return await signIn(request, reply, result);
    } catch (error) {
      return failed(request, reply, error);
    }
  });

  app.post("/auth/sso/saml/acs", limit(30), async (request, reply) => {
    try {
      const { SAMLResponse, RelayState } = acsBody.parse(request.body);
      await sso.receiveSaml(RelayState, SAMLResponse);
      return reply.redirect(`${appUrl}/api/v1/auth/sso/saml/complete?state=${encodeURIComponent(RelayState)}`, 303);
    } catch (error) {
      return failed(request, reply, error);
    }
  });

  app.get("/auth/sso/saml/complete", limit(30), async (request, reply) => {
    try {
      const { state } = callbackQuery.parse(request.query);
      const result = await sso.completeSaml(state, request.cookies[BROWSER_COOKIE]);
      reply.clearCookie(BROWSER_COOKIE, cookieOptions);
      return await signIn(request, reply, result);
    } catch (error) {
      return failed(request, reply, error);
    }
  });
};
