import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import { currentContext, newTraceId, parseTraceId, traceparent, withContext } from "./context.js";
import { reportError } from "./errors.js";
import { loggerOptions } from "./logger.js";

/**
 * Fastify constructor options. `edge` is the public gateway: it starts the trace itself and
 * ignores any id a client sends.
 */
export function observabilityOptions(service: string, level: string, { edge = false } = {}) {
  return {
    logger: loggerOptions(service, level),
    genReqId: (request: IncomingMessage) => (!edge && (request.headers["x-request-id"] as string)) || randomUUID(),
    childLoggerFactory: ((logger, bindings, options, request) => {
      const traceId = (!edge && parseTraceId(request.headers.traceparent)) || newTraceId();
      // Rewritten so that the handler, and the gateway's proxy, see the same trace id.
      request.headers.traceparent = traceparent(traceId);
      return logger.child({ ...bindings, traceId }, options);
    }) satisfies FastifyServerOptions["childLoggerFactory"],
  };
}

/** Call before adding routes and plugins. */
export function registerObservability(app: FastifyInstance) {
  app.addHook("onRequest", (request, _reply, done) => {
    withContext({ requestId: request.id, traceId: parseTraceId(request.headers.traceparent) }, done);
  });
  // Again after the body is read, which can lose the context set above.
  app.addHook("preHandler", (request, _reply, done) => {
    withContext({ requestId: request.id, traceId: parseTraceId(request.headers.traceparent) }, done);
  });
  // Server errors carry the request id, so a user can quote it.
  app.addHook("preSerialization", async (request, reply, payload) => {
    const body = payload as { error?: { code?: unknown } } | null;
    if (reply.statusCode < 500 || !body?.error?.code) return payload;
    return { ...body, error: { ...body.error, requestId: request.id } };
  });
  app.addHook("onError", async (request, _reply, error) => {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) reportError(error, { ...currentContext(), requestId: request.id, route: request.routeOptions.url, method: request.method });
  });
}
