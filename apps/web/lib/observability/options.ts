import { scrub } from "@agentflow/observability/scrub";

/** Shared by the browser and server Sentry setups: errors only, nothing about the user, no secrets. */
export const sentryOptions = {
  tracesSampleRate: 0,
  dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
  beforeSend: <T>(event: T) => scrub(event),
  beforeBreadcrumb: <T>(breadcrumb: T) => scrub(breadcrumb),
};
