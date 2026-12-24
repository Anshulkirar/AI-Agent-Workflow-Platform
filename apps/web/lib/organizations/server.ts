import { cookies, headers } from "next/headers";
import { SESSION_COOKIE_NAME, WORKSPACE_COOKIE_NAME, type Organization } from "@agentflow/types";

const API_URL = process.env.API_URL ?? "http://127.0.0.1:4000";

/** The signed-in user's organizations, plus which workspace to show: the remembered one if still valid. */
export async function getWorkspaceContext() {
  const cookieStore = await cookies();
  const forwardedFor = (await headers()).get("x-forwarded-for");
  const response = await fetch(`${API_URL}/v1/organizations`, {
    headers: {
      cookie: `${SESSION_COOKIE_NAME}=${cookieStore.get(SESSION_COOKIE_NAME)?.value ?? ""}`,
      ...(forwardedFor && { "x-forwarded-for": forwardedFor }),
    },
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Loading organizations failed with status ${response.status}`);
  const organizations = (await response.json()) as Organization[];

  const open = organizations.flatMap((organization) =>
    organization.workspaces
      .filter((workspace) => !workspace.archivedAt)
      .map((workspace) => ({ organizationId: organization.id, workspaceId: workspace.id })),
  );
  const remembered = cookieStore.get(WORKSPACE_COOKIE_NAME)?.value;
  const current = open.find((scope) => scope.workspaceId === remembered) ?? open[0] ?? null;

  return { organizations, current };
}
