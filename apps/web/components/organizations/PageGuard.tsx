"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Lock } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/PageKit";
import { permissionForPath, usePermissions } from "@/lib/organizations/permissions";

/** Covers typed and bookmarked URLs, which hiding navigation links does not. */
export function PageGuard({ children }: { children: ReactNode }) {
  const permission = permissionForPath(usePathname());
  const { role, can } = usePermissions();
  if (!permission || can(permission)) return children;

  return (
    <EmptyState
      icon={Lock}
      title="You don't have access to this page"
      description={`Your role in this organization is ${role}. Ask an owner or admin if you need more access.`}
      action={
        <Link href="/dashboard" className={buttonVariants({ variant: "secondary", size: "sm" })}>
          Back to dashboard
        </Link>
      }
    />
  );
}
