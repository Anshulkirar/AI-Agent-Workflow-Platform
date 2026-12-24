import * as Sentry from "@sentry/node";
import { currentContext } from "./context.js";
import type { Logger } from "./logger.js";
import { scrub } from "./scrub.js";

let enabled = false;

/**
 * Reports to Sentry when SENTRY_DSN is set (leave it empty in development and tests), and always
 * logs and exits on an uncaught exception or unhandled rejection.
 */
export function initErrorReporting(service: string, logger: Logger) {
  const dsn = process.env.SENTRY_DSN;
  if (dsn && !enabled) {
    Sentry.init({
      dsn,
      environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || "development",
      release: process.env.SENTRY_RELEASE || undefined,
      serverName: service,
      initialScope: { tags: { service } },
      tracesSampleRate: 0,
      // Nothing about the request or user is collected on its own.
      dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
      // Handled below, so that they are also logged.
      integrations: (integrations) => integrations.filter((integration) => !["OnUncaughtException", "OnUnhandledRejection", "Console"].includes(integration.name)),
      beforeSend: (event) => scrub(event),
      beforeBreadcrumb: (breadcrumb) => scrub(breadcrumb),
    });
    enabled = true;
  }

  const crash = (kind: string) => (cause: unknown) => {
    logger.fatal({ err: cause, kind }, "process crashed");
    reportError(cause, { kind });
    void flushErrors().finally(() => process.exit(1));
  };
  process.on("uncaughtException", crash("uncaughtException"));
  process.on("unhandledRejection", crash("unhandledRejection"));
}

/** Sends an error with the current context. `extra` is scrubbed; string values become tags. */
export function reportError(cause: unknown, extra: Record<string, unknown> = {}) {
  if (!enabled) return;
  const fields: Record<string, unknown> = scrub({ ...currentContext(), ...extra });
  Sentry.captureException(cause, {
    tags: Object.fromEntries(Object.entries(fields).filter(([, value]) => typeof value === "string")) as Record<string, string>,
    extra: fields,
  });
}

export const flushErrors = async () => void (enabled && (await Sentry.flush(2000).catch(() => false)));
