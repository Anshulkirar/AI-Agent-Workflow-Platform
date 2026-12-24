import { INVITABLE_ROLES, ORG_ROLES } from "@agentflow/types";
import { z } from "zod";

const organizationName = z
  .string({ error: "Name is required." })
  .trim()
  .min(2, { error: "Use at least 2 characters." })
  .max(100, { error: "Use at most 100 characters." });
const slug = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/, {
    error: "Use 3–32 lowercase letters, numbers or dashes (not at the ends).",
  });
const workspaceName = z
  .string({ error: "Name is required." })
  .trim()
  .min(1, { error: "Name is required." })
  .max(100, { error: "Use at most 100 characters." });
const description = z.string().trim().max(500, { error: "Use at most 500 characters." });
const email = z
  .string({ error: "Email is required." })
  .trim()
  .toLowerCase()
  .pipe(z.email({ error: "Enter a valid email address." }).max(254));

export const createOrganizationSchema = z.object({ name: organizationName, slug: slug.optional() });
export const updateOrganizationSchema = z.object({ name: organizationName.optional(), slug: slug.optional() });
export const createWorkspaceSchema = z.object({ name: workspaceName, description: description.default("") });
export const updateWorkspaceSchema = z.object({
  name: workspaceName.optional(),
  description: description.optional(),
  archived: z.boolean().optional(),
});
export const changeRoleSchema = z.object({ role: z.enum(ORG_ROLES) });
export const invitationSchema = z.object({
  email,
  role: z.enum(INVITABLE_ROLES).default("member"),
});
export const invitationTokenSchema = z.object({ token: z.string().min(1).max(256) });
