import * as Sentry from "@sentry/nextjs";
import { sentryOptions } from "@/lib/observability/options";

// Reports uncaught browser errors and unhandled rejections. Off unless a DSN was set at build time.
if (process.env.NEXT_PUBLIC_SENTRY_DSN) {
  Sentry.init({
    ...sentryOptions,
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || process.env.NODE_ENV,
    initialScope: { tags: { service: "web-browser" } },
  });
}
