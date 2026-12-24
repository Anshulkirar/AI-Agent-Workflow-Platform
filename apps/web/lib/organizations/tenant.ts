import { ORGANIZATION_HEADER, WORKSPACE_HEADER, type TenantScope } from "@agentflow/types";

/*
 * The workspace this browser tab is showing. It lives in memory, not only in the cookie, so a tab
 * left open on one workspace keeps sending that workspace even after another tab switches.
 * The server re-checks membership on every request, so these values grant nothing by themselves.
 */
let active: TenantScope | null = null;

export function setActiveScope(scope: TenantScope) {
  // Never on the server: module state there is shared between all visitors.
  if (typeof window !== "undefined") active = scope;
}

export const activeWorkspaceId = () => active?.workspaceId;

/** Add to every request for tenant data. */
export function tenantHeaders(): Record<string, string> {
  if (!active) return {};
  return { [ORGANIZATION_HEADER]: active.organizationId, [WORKSPACE_HEADER]: active.workspaceId };
}
