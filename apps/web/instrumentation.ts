import * as Sentry from "@sentry/nextjs";
import type { Instrumentation } from "next";
import { scrubText } from "@agentflow/observability/scrub";
import { sentryOptions } from "@/lib/observability/options";

export function register() {
  if (!process.env.SENTRY_DSN) return;
  Sentry.init({
    ...sentryOptions,
    dsn: process.env.SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV,
    release: process.env.SENTRY_RELEASE || undefined,
    initialScope: { tags: { service: "web" } },
  });
}

/** Errors while rendering pages or in route handlers, logged in the same shape as the services' logs. */
export const onRequestError: Instrumentation.onRequestError = (error, request, context) => {
  const cause = error instanceof Error ? error : new Error(String(error));
  console.error(
    JSON.stringify({
      level: "error",
      time: new Date().toISOString(),
      service: "web",
      msg: "request_failed",
      method: request.method,
      url: scrubText(request.path),
      route: context.routePath,
      err: { type: cause.name, message: scrubText(cause.message), stack: cause.stack && scrubText(cause.stack) },
    }),
  );
  Sentry.captureRequestError(error, request, context);
};
