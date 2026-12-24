import { pino, stdSerializers, type DestinationStream, type Logger, type LoggerOptions } from "pino";
import { currentContext } from "./context.js";
import { scrub, scrubText } from "./scrub.js";

export type { Logger };

const error = (value: unknown) => (value instanceof Error ? scrub({ ...stdSerializers.err(value), raw: undefined }) : scrub(value));

/** One log shape for every service: time, level, service, env, msg, plus the current context. */
export function loggerOptions(service: string, level = process.env.LOG_LEVEL || "info"): LoggerOptions {
  return {
    level,
    base: { service, env: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || "development" },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
      log: (object) => scrub(object),
    },
    serializers: {
      err: error,
      error,
      req: (request) => ({ method: request.method, url: scrubText(request.url ?? ""), remoteAddress: request.ip ?? request.socket?.remoteAddress }),
      res: (reply) => ({ statusCode: reply.statusCode }),
    },
    mixin: (_fields, _level, logger) => {
      const { traceId, requestId, runId, jobId } = currentContext();
      // Fields already bound to this logger (Fastify's reqId and traceId) are not written twice.
      const bound = logger.bindings();
      return Object.fromEntries(Object.entries({ traceId, reqId: requestId, runId, jobId }).filter(([key, value]) => value && !(key in bound)));
    },
    hooks: {
      logMethod(args, method) {
        method.apply(this, args.map((arg) => (typeof arg === "string" ? scrubText(arg) : arg)) as typeof args);
      },
    },
  };
}

export const createLogger = (service: string, level?: string, destination?: DestinationStream): Logger =>
  pino(loggerOptions(service, level), destination as DestinationStream);
