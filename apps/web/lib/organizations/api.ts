import type {
  ApiErrorBody,
  CreatedInvitation,
  Invitation,
  InvitationPreview,
  Organization,
  OrganizationMember,
  OrgRole,
  Workspace,
} from "@agentflow/types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong. Please try again.";

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    method,
    cache: "no-store",
    ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T;

  const payload = (await response.json().catch(() => null)) as ApiErrorBody | null;
  // A field message ("That URL name is already taken.") is more useful than the generic one.
  const message = payload?.error.details?.[0]?.message ?? payload?.error.message ?? "Something went wrong.";
  throw new ApiError(response.status, message);
}

const org = (id: string) => `/organizations/${id}`;

export const organizationsApi = {
  list: () => request<Organization[]>("GET", "/organizations"),
  create: (name: string) => request<Organization>("POST", "/organizations", { name }),
  update: (id: string, patch: { name?: string; slug?: string }) => request<Organization>("PATCH", org(id), patch),

  members: (id: string) => request<OrganizationMember[]>("GET", `${org(id)}/members`),
  changeRole: (id: string, userId: string, role: OrgRole) =>
    request<void>("PATCH", `${org(id)}/members/${userId}`, { role }),
  removeMember: (id: string, userId: string) => request<void>("DELETE", `${org(id)}/members/${userId}`),

  createWorkspace: (id: string, name: string, description = "") =>
    request<Workspace>("POST", `${org(id)}/workspaces`, { name, description }),
  updateWorkspace: (id: string, workspaceId: string, patch: { name?: string; description?: string; archived?: boolean }) =>
    request<Workspace>("PATCH", `${org(id)}/workspaces/${workspaceId}`, patch),

  invitations: (id: string) => request<Invitation[]>("GET", `${org(id)}/invitations`),
  /** Inviting an address again issues a new link and voids the old one. */
  invite: (id: string, email: string, role: Invitation["role"]) =>
    request<CreatedInvitation>("POST", `${org(id)}/invitations`, { email, role }),
  revokeInvitation: (id: string, invitationId: string) =>
    request<void>("DELETE", `${org(id)}/invitations/${invitationId}`),

  lookupInvitation: (token: string) => request<InvitationPreview>("POST", "/invitations/lookup", { token }),
  acceptInvitation: (token: string) => request<{ organizationId: string }>("POST", "/invitations/accept", { token }),
};
