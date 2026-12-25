// Shared domain types consumed by api, worker and web.

// --- Errors: every service responds with this envelope ---

export type ErrorCode =
  | "BAD_REQUEST"
  | "VALIDATION_ERROR"
  | "UNAUTHENTICATED"
  | "INTERNAL_AUTH_FAILED"
  | "FORBIDDEN"
  | "INVALID_CREDENTIALS"
  | "INVALID_TWO_FACTOR_CODE"
  | "TWO_FACTOR_CHALLENGE_EXPIRED"
  | "FORBIDDEN_ORIGIN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PAYMENT_REQUIRED"
  | "PLAN_LIMIT_REACHED"
  | "EMAIL_TAKEN"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "RATE_LIMITED"
  | "INTERNAL_ERROR"
  | "SERVICE_UNAVAILABLE"
  | "GATEWAY_TIMEOUT";

export type FieldError = { field: string; message: string };

export type ApiErrorBody = {
  error: { code: ErrorCode; message: string; details?: FieldError[] };
};

// --- Auth ---

/** Name of the HttpOnly cookie that carries the opaque session token. */
export const SESSION_COOKIE_NAME = "af_session";

/** The only user shape that ever leaves the auth service — never includes the password hash. */
export type PublicUser = {
  id: string;
  email: string;
  name: string;
  createdAt: string;
  role: "member" | "admin";
};

export type RegisterRequest = { name: string; email: string; password: string };
export type LoginRequest = {
  email: string;
  password: string;
  remember?: boolean;
};

export type AuthResponse = { user: PublicUser };
/** `POST /auth/login`: signed in, or (with 2FA on) a challenge to send to `/auth/login/2fa` with a code. */
export type LoginResponse = AuthResponse | { twoFactorRequired: true; challengeToken: string };
export type TwoFactorStatus = { enabled: boolean; enabledAt: string | null; recoveryCodesRemaining: number };
export type TwoFactorSetupResponse = { secret: string; otpauthUri: string; qrCode: string };
export type MeResponse = { user: PublicUser; session: { expiresAt: string } };

/** Auth service → gateway, from the internal-only `POST /internal/sessions/verify`. */
export type SessionVerification = { userId: string; sessionId: string; role: "member" | "admin" };

// --- Workflows ---
export type WorkflowStatus = "active" | "paused" | "draft" | "archived";
export type WorkflowTrigger = {
  type: "manual" | "schedule" | "webhook" | "event";
  schedule?: string;
  event?: string;
};
export type WorkflowGraph = {
  nodes: Array<{
    id: string;
    position: { x: number; y: number };
    data: {
      kind: string;
      label: string;
      toolId?: string;
      config: Record<string, string | number | boolean>;
    };
  }>;
  edges: Array<{
    id: string;
    source: string;
    target: string;
    sourceHandle?: string | null;
    label?: string;
  }>;
};
export type WorkflowSettings = {
  model: string;
  temperature: number;
  maxTokens: number;
  topP: number;
  streaming: boolean;
  memory: boolean;
  responseFormat: "text" | "markdown" | "json";
};
export type WorkflowDefinition = {
  name: string;
  description: string;
  icon: string;
  color: string;
  status: WorkflowStatus;
  trigger: WorkflowTrigger;
  tags: string[];
  graph: WorkflowGraph;
  settings: WorkflowSettings;
};

// --- Agents ---
export type AgentStatus = "active" | "inactive" | "draft" | "archived";
export type AgentDefinition = {
  name: string;
  description: string;
  icon: string;
  color: string;
  status: AgentStatus;
  instructions: string;
  tools: string[];
  knowledge: string[];
  settings: WorkflowSettings;
  workflow?: WorkflowGraph;
};

// --- Organizations (multi-tenancy) ---
// Tenant = organization. Every resource (agent, workflow, tool, source, run) belongs to one
// workspace inside one organization. Membership and roles are per organization.

/** Ordered from most to least powerful. */
export const ORG_ROLES = ["owner", "admin", "developer", "member", "viewer"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];
/** Roles an invitation can carry. Ownership is only granted to someone who is already a member. */
export const INVITABLE_ROLES = ["admin", "developer", "member", "viewer"] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

// --- Permissions (RBAC) ---
// Code asks "does this role have permission X?", never "is this an admin?", so what a role may do
// is decided here and nowhere else. Services enforce it; the web app only uses it to hide things.

const VIEWER = [
  "organization:read",
  "agents:read",
  "workflows:read",
  "tools:read",
  "knowledge:read",
  "runs:read",
] as const;

/** Runs what others built, and looks after their own knowledge sources and runs. */
const MEMBER = [...VIEWER, "runs:create", "knowledge:write"] as const;

/** Builds agents and workflows. Can delete their own, and manage anyone's runs and knowledge. */
const DEVELOPER = [
  ...MEMBER,
  "agents:write",
  "agents:delete",
  "workflows:write",
  "workflows:delete",
  "tools:execute",
  "tools:attach",
  "runs:manage_any",
  "knowledge:manage_any",
  "analytics:read",
  "api_keys:manage",
] as const;

/** Runs the organization: people, workspaces, credentials, and anything anyone created. */
const ADMIN = [
  ...DEVELOPER,
  "agents:delete_any",
  "workflows:delete_any",
  "tools:manage",
  "members:manage",
  "invitations:manage",
  "workspaces:manage",
  "organization:update",
  "integrations:manage",
  "billing:manage",
] as const;

const OWNER = [...ADMIN, "owners:manage"] as const;

export type Permission = (typeof OWNER)[number];

export const ROLE_PERMISSIONS: Record<OrgRole, readonly Permission[]> = {
  owner: OWNER,
  admin: ADMIN,
  developer: DEVELOPER,
  member: MEMBER,
  viewer: VIEWER,
};

/** False for a role this build doesn't know, so an unexpected value grants nothing. */
export function can(role: OrgRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

/** Resource-level rule: creators may act on their own things, `anyPermission` covers the rest. */
export function canOnResource(
  actor: { role: OrgRole; userId: string },
  ownerId: string,
  anyPermission: Permission,
): boolean {
  return actor.userId === ownerId || can(actor.role, anyPermission);
}

/**
 * Who may move a member from `current` to `next`. Anything touching the owner role needs an
 * owner, so an admin can neither promote themselves nor demote one.
 */
export function canAssignRole(actor: OrgRole, current: OrgRole, next: OrgRole): boolean {
  if (!can(actor, "members:manage")) return false;
  return (current !== "owner" && next !== "owner") || can(actor, "owners:manage");
}

/** Headers a client sends to say which workspace a request is for. A request, not a proof. */
export const ORGANIZATION_HEADER = "x-organization-id";
export const WORKSPACE_HEADER = "x-workspace-id";
/** Remembers the last selected workspace across page loads (web app only). */
export const WORKSPACE_COOKIE_NAME = "af_workspace";

/** Where a request acts. Filtering by both ids is what isolates tenants. */
export type TenantScope = { organizationId: string; workspaceId: string };
/** A scope the auth service has confirmed the user belongs to, with their role there. */
export type Membership = TenantScope & { role: OrgRole };
export type TenantContext = Membership & { userId: string };

export type Workspace = {
  id: string;
  name: string;
  description: string;
  archivedAt: string | null;
  createdAt: string;
};

/** One of the signed-in user's organizations, with their role in it. */
export type Organization = {
  id: string;
  name: string;
  slug: string;
  role: OrgRole;
  memberCount: number;
  /** Archived workspaces are included only for owners and admins. */
  workspaces: Workspace[];
  createdAt: string;
};

export type OrganizationMember = {
  userId: string;
  name: string;
  email: string;
  role: OrgRole;
  joinedAt: string;
};

export type Invitation = {
  id: string;
  email: string;
  role: InvitableRole;
  expiresAt: string;
  createdAt: string;
};
/** The token is returned only when it is created or renewed; the database stores its hash. */
export type CreatedInvitation = Invitation & { token: string };
/** What the holder of an invitation link sees before accepting. */
export type InvitationPreview = {
  organizationName: string;
  email: string;
  role: Invitation["role"];
  expiresAt: string;
};

/**
 * Credits charged per billable unit of execution. Everything else (sign-in, reads, listing, other
 * API requests) is free. A workflow run is charged once, plus each agent run and tool call in it.
 */
export const CREDIT_PRICING = {
  agent_execution: 1,
  workflow_execution: 1,
  tool_call: 1,
} as const;

// --- Human approval (workflow approval nodes) ---

/** Who an approval node may ask for: this role or a more powerful one. Viewers never decide. */
export const APPROVER_ROLES = ["owner", "admin", "developer", "member"] as const;
export type ApproverRole = (typeof APPROVER_ROLES)[number];

/** The roles that satisfy `required`. Empty for a value this build doesn't know. */
export function approverRoles(required: ApproverRole): OrgRole[] {
  const last = APPROVER_ROLES.indexOf(required);
  return last < 0 ? [] : ORG_ROLES.slice(0, last + 1);
}

export function canDecideApproval(
  actor: { role: OrgRole; userId: string },
  approval: { approverRole: ApproverRole; requireDifferentPerson: boolean; requestedBy: string },
): boolean {
  if (approval.requireDifferentPerson && actor.userId === approval.requestedBy) return false;
  return approverRoles(approval.approverRole).includes(actor.role);
}

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "cancelled";
export type ApprovalEvent = {
  id: number;
  actorId: string | null;
  action: "requested" | "commented" | "approved" | "rejected" | "expired" | "cancelled";
  comment: string | null;
  createdAt: string;
};
export type Approval = {
  id: string;
  runId: string;
  nodeId: string;
  workflowId: string;
  workflowName: string;
  title: string;
  instructions: string;
  payload: unknown;
  approverRole: ApproverRole;
  requireDifferentPerson: boolean;
  requestedBy: string;
  status: ApprovalStatus;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  /** Whether the caller may approve or reject it now. */
  canDecide: boolean;
  /** Only on a single approval. */
  events?: ApprovalEvent[];
};

/** Hard limits on advanced workflow execution. The API validates against them and the worker enforces them. */
export const FLOW_LIMITS = {
  maxNodes: 200,
  maxDelaySeconds: 7 * 24 * 3600,
  defaultIterations: 10,
  maxIterations: 100,
  maxRetries: 5,
  /** Levels of sub-workflows below the run a person started. */
  maxDepth: 5,
  /** All runs started, directly or indirectly, by one run. */
  maxChildRuns: 200,
  maxLoopResultBytes: 1_000_000,
} as const;
export const LOOP_MODES = ["forEach", "times", "until"] as const;
export type LoopMode = (typeof LOOP_MODES)[number];
