import type { Config } from "./config.js";

/**
 * One entry per microservice behind the gateway. Adding a service = one entry here plus one
 * `<NAME>_SERVICE_URL` in config.ts. Every service must expose `GET /health` for readiness checks.
 */
export type ServiceRoute = {
  name: string;
  /** Public path on the gateway, e.g. `/v1/agents`. Only paths under a prefix are forwarded. */
  prefix: string;
  /** Base URL of the service, reachable only on the internal network. */
  upstream: string;
  /** Path the prefix maps to on the service, e.g. `/agents`. */
  rewritePrefix: string;
  /**
   * - `public`: forwarded as is; the service handles its own credentials (sign-in, sign-up).
   * - `session`: the gateway requires a valid session first, then forwards the caller's identity
   *   as `x-user-id` / `x-session-id` instead of the session cookie.
   */
  access: "public" | "session";
};

export function serviceRoutes(config: Config): ServiceRoute[] {
  return [
    {
      name: "auth",
      prefix: "/v1/auth",
      upstream: config.AUTH_SERVICE_URL,
      rewritePrefix: "/auth",
      access: "public",
    },
    // Same upstream as auth, which owns organizations and reads the session cookie itself.
    {
      name: "organizations",
      prefix: "/v1/organizations",
      upstream: config.AUTH_SERVICE_URL,
      rewritePrefix: "/organizations",
      access: "public",
    },
    {
      name: "invitations",
      prefix: "/v1/invitations",
      upstream: config.AUTH_SERVICE_URL,
      rewritePrefix: "/invitations",
      access: "public",
    },
    {
      name: "subscriptions",
      prefix: "/v1/subscriptions",
      upstream: config.AUTH_SERVICE_URL,
      rewritePrefix: "/subscriptions",
      access: "public",
    },
    {
      name: "platform",
      prefix: "/v1/platform",
      upstream: config.AUTH_SERVICE_URL,
      rewritePrefix: "/platform",
      access: "public",
    },
    {
      name: "workflow",
      prefix: "/v1/workflows",
      upstream: config.WORKFLOW_SERVICE_URL,
      rewritePrefix: "/workflows",
      access: "session",
    },
    {
      name: "agent",
      prefix: "/v1/agents",
      upstream: config.AGENT_SERVICE_URL,
      rewritePrefix: "/agents",
      access: "session",
    },
    {
      name: "execution",
      prefix: "/v1/runs",
      upstream: config.EXECUTION_SERVICE_URL,
      rewritePrefix: "/runs",
      access: "session",
    },
    // Same upstream as runs: an approval is part of a run's state.
    {
      name: "approvals",
      prefix: "/v1/approvals",
      upstream: config.EXECUTION_SERVICE_URL,
      rewritePrefix: "/approvals",
      access: "session",
    },
    {
      name: "tools",
      prefix: "/v1/tools",
      upstream: config.TOOLS_SERVICE_URL,
      rewritePrefix: "/tools",
      access: "session",
    },
    {
      name: "knowledge",
      prefix: "/v1/knowledge",
      upstream: config.KNOWLEDGE_SERVICE_URL,
      rewritePrefix: "/knowledge",
      access: "session",
    },
  ];
}
