import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import DashboardLayout from "@/components/dashboard/DashboardLayout";
import { CreateOrganizationForm } from "@/components/organizations/CreateOrganizationForm";
import { CurrentUserProvider } from "@/lib/auth/current-user";
import { getCurrentUser } from "@/lib/auth/server";
import { OrganizationProvider } from "@/lib/organizations/context";
import { getWorkspaceContext } from "@/lib/organizations/server";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const { organizations, current } = await getWorkspaceContext();
  // Possible after leaving every organization: there is no data to show until one exists.
  if (!current) {
    return (
      <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center gap-4 px-4">
        <h1 className="text-xl font-bold tracking-tight">Create an organization</h1>
        <p className="text-sm text-muted-foreground">You don&apos;t belong to one yet. You can also open an invitation link.</p>
        <CreateOrganizationForm />
      </main>
    );
  }

  return (
    <CurrentUserProvider user={user}>
      <OrganizationProvider organizations={organizations} {...current}>
        {/* Keyed so that moving to another workspace remounts every page. */}
        <DashboardLayout key={current.workspaceId}>{children}</DashboardLayout>
      </OrganizationProvider>
    </CurrentUserProvider>
  );
}
