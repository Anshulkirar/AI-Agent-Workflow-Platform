// Service-to-service authentication: every /internal/* route requires the shared INTERNAL_API_TOKEN.
// Server-side only. The frontend must never import this or see the token.
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { traceHeaders } from "@agentflow/observability";

export const INTERNAL_TOKEN_HEADER = "x-internal-token";

/** Headers that authenticate a call to another service's /internal/* route. */
export const internalHeaders = (token: string): Record<string, string> => ({ ...traceHeaders(), [INTERNAL_TOKEN_HEADER]: token });

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Answers 401 on any /internal/* route without the right token. Call before adding routes. */
export function registerInternalAuth(app: FastifyInstance, token: string) {
  if (!token) throw new Error("An internal API token is required.");
  const expected = digest(token);

  app.addHook("onRequest", async (request, reply) => {
    // The matched route pattern, not the raw URL, so encoding tricks cannot slip past.
    if (!request.routeOptions.url?.startsWith("/internal/")) return;
    const supplied = request.headers[INTERNAL_TOKEN_HEADER];
    // Digests have equal length, so the comparison takes constant time whatever was sent.
    if (typeof supplied !== "string" || !timingSafeEqual(digest(supplied), expected)) {
      return reply
        .code(401)
        .send({ error: { code: "INTERNAL_AUTH_FAILED", message: "A valid internal API token is required." } });
    }
  });
}
