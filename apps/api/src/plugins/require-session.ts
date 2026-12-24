import {
  SESSION_COOKIE_NAME,
  type SessionVerification,
} from "@agentflow/types";
import { INTERNAL_TOKEN_HEADER, internalHeaders } from "@agentflow/tenancy";
import type {
  FastifyInstance,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from "fastify";
import { AppError, serviceUnavailable } from "../errors.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Route guard: `{ preHandler: app.requireSession }`. Sets `request.identity` or answers 401. */
    requireSession: preHandlerAsyncHookHandler;
    requireRole: (...roles: Array<SessionVerification["role"]>) => preHandlerAsyncHookHandler;
  }
  interface FastifyRequest {
    identity?: SessionVerification;
  }
}

// Headers the gateway uses to tell downstream services who is calling. Only the gateway may set them.
const IDENTITY_HEADERS = ["x-user-id", "x-session-id", INTERNAL_TOKEN_HEADER] as const;

const unauthenticated = () =>
  new AppError(401, "UNAUTHENTICATED", "You need to sign in to continue.");

export function registerRequireSession(
  app: FastifyInstance,
  authServiceUrl: string,
  internalToken: string,
) {
  // A client could send `x-user-id: <someone else>`; drop such headers before anything else runs.
  app.addHook("onRequest", async (request) => {
    for (const header of IDENTITY_HEADERS) delete request.headers[header];
  });

  const verifyUrl = new URL("/internal/sessions/verify", authServiceUrl);

  app.decorate(
    "requireSession",
    async function requireSession(request: FastifyRequest) {
      const token = request.cookies[SESSION_COOKIE_NAME];
      if (!token) throw unauthenticated();

      let response: Response;
      try {
        response = await fetch(verifyUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": request.id,
            ...internalHeaders(internalToken),
          },
          body: JSON.stringify({ token }),
          signal: AbortSignal.timeout(3_000),
        });
      } catch (error) {
        request.log.error(error, "auth service unreachable");
        throw serviceUnavailable();
      }

      // A rejected internal token is our misconfiguration, not the user's session: don't sign them out.
      if (response.status === 401) {
        const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
        if (body?.error?.code === "INTERNAL_AUTH_FAILED") {
          request.log.error("auth service rejected INTERNAL_API_TOKEN");
          throw serviceUnavailable();
        }
      }
      if (response.status === 401 || response.status === 400)
        throw unauthenticated();
      if (!response.ok) throw serviceUnavailable();

      request.identity = (await response.json()) as SessionVerification;
    },
  );

  app.decorate(
    "requireRole",
    (...roles: Array<SessionVerification["role"]>) =>
      async function requireRole(request: FastifyRequest, reply) {
        if (!request.identity) {
          await app.requireSession(request, reply);
        }
        if (!request.identity || !roles.includes(request.identity.role)) {
          throw new AppError(403, "FORBIDDEN", "You do not have permission to perform this action.");
        }
      },
  );
}

/** For proxies to downstream services: forward the verified identity as headers. */
export function withIdentityHeaders<T extends object>(
  request: Pick<FastifyRequest, "identity">,
  headers: T,
) {
  if (!request.identity) return headers;
  return {
    ...headers,
    "x-user-id": request.identity.userId,
    "x-session-id": request.identity.sessionId,
  };
}
