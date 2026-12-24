"use client";

import Link from "next/link";
import { useId } from "react";
import { useOrganization } from "@/lib/organizations/context";
import { openWorkspace } from "@/lib/organizations/switch";
import { Select } from "@/components/ui/Field";

/** One list of every workspace the user can open, grouped by organization. */
export function WorkspaceSwitcher({ onNavigate }: { onNavigate?: () => void }) {
  const { organizations, workspace } = useOrganization();
  const id = useId();

  return (
    <div className="mb-4 collapsed:hidden">
      <label htmlFor={id} className="sr-only">
        Organization and workspace
      </label>
      <Select
        id={id}
        value={workspace.id}
        onChange={(event) => openWorkspace(event.target.value)}
        className="w-57 [&_select]:h-10 [&_select]:text-[13px]"
      >
        {organizations.map((organization) => (
          <optgroup key={organization.id} label={organization.name}>
            {organization.workspaces
              .filter((item) => !item.archivedAt)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {organization.name}
                </option>
              ))}
          </optgroup>
        ))}
      </Select>
      <Link
        href="/settings/organization"
        onClick={onNavigate}
        className="mt-1.5 block px-3 text-[11px] font-medium text-muted-foreground hover:text-foreground"
      >
        Manage organizations
      </Link>
    </div>
  );
}
