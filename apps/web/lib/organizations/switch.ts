import { WORKSPACE_COOKIE_NAME } from "@agentflow/types";

/**
 * Remembers the choice and loads the app fresh. A full navigation on purpose: every cache and
 * in-memory store is dropped, so nothing from the previous workspace can stay on screen.
 */
export function openWorkspace(workspaceId: string, path = "/dashboard") {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${WORKSPACE_COOKIE_NAME}=${workspaceId}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
  window.location.assign(path);
}
