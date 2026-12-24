"use client";

import { can, canOnResource, type Permission } from "@agentflow/types";
import { useCurrentUser } from "@/lib/auth/current-user";
import { useOrganization } from "./context";

/*
 * What to show the signed-in user. Purely cosmetic: hiding a button protects nothing, because
 * every service checks the same permission map again on each request.
 */
export function usePermissions() {
  const { organization } = useOrganization();
  const { id: userId } = useCurrentUser();
  const { role } = organization;
  return {
    role,
    can: (permission: Permission) => can(role, permission),
    /** For one item: its creator, or a role holding `anyPermission`. No owner = made in this browser. */
    canOn: (ownerId: string | undefined, anyPermission: Permission) =>
      !ownerId || canOnResource({ role, userId }, ownerId, anyPermission),
  };
}

/** Pages that need more than read access. Used by the page guard and by navigation. */
const pagePermissions: [RegExp, Permission][] = [
  [/^\/agents\/(new|[^/]+\/(edit|builder))$/, "agents:write"],
  [/^\/workflows\/(new|[^/]+\/(edit|builder))$/, "workflows:write"],
  [/^\/tools\/new$/, "tools:manage"],
  [/^\/integrations$/, "integrations:manage"],
  [/^\/analytics$/, "analytics:read"],
  [/^\/settings\/workspace$/, "workspaces:manage"],
  [/^\/settings\/api-keys$/, "api_keys:manage"],
  [/^\/settings\/billing$/, "billing:manage"],
];

export function permissionForPath(path: string): Permission | null {
  return pagePermissions.find(([pattern]) => pattern.test(path))?.[1] ?? null;
}
