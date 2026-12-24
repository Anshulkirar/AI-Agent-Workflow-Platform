"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { Organization, Workspace } from "@agentflow/types";
import { setActiveScope } from "./tenant";

type OrganizationContextValue = {
  organizations: Organization[];
  /** The organization and workspace currently on screen. */
  organization: Organization;
  workspace: Workspace;
};

const OrganizationContext = createContext<OrganizationContextValue | null>(null);

export function OrganizationProvider({
  organizations,
  organizationId,
  workspaceId,
  children,
}: {
  organizations: Organization[];
  organizationId: string;
  workspaceId: string;
  children: ReactNode;
}) {
  const organization = organizations.find((item) => item.id === organizationId)!;
  const workspace = organization.workspaces.find((item) => item.id === workspaceId)!;
  // During render, not in an effect: children's effects run first and already need it.
  setActiveScope({ organizationId, workspaceId });

  return (
    <OrganizationContext.Provider
      value={{ organizations, organization, workspace }}
    >
      {children}
    </OrganizationContext.Provider>
  );
}

export function useOrganization(): OrganizationContextValue {
  const value = useContext(OrganizationContext);
  if (!value) throw new Error("useOrganization must be used inside the dashboard layout");
  return value;
}
