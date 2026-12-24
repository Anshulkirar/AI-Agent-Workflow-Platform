"use client";

import { useRouter } from "next/navigation";
import { useCallback, useDeferredValue, useEffect, useState, type FormEvent } from "react";
import { Check, LogOut, MailPlus, Minus, RefreshCw, Trash2, UserPlus, Users, X } from "lucide-react";
import {
  can,
  canAssignRole,
  INVITABLE_ROLES,
  ORG_ROLES,
  type Invitation,
  type OrganizationMember,
  type OrgRole,
  type Permission,
} from "@agentflow/types";
import { buttonVariants } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { CopyButton } from "@/components/ui/CopyButton";
import { Dialog } from "@/components/ui/Dialog";
import { Field, Select, inputClass } from "@/components/ui/Field";
import { EmptyState, SearchInput } from "@/components/ui/PageKit";
import { RelativeTime } from "@/components/ui/RelativeTime";
import { useCurrentUser } from "@/lib/auth/current-user";
import { cn } from "@/lib/cn";
import { errorMessage, organizationsApi } from "@/lib/organizations/api";
import { useOrganization } from "@/lib/organizations/context";
import { toast } from "@/lib/toast";
import type { AvatarColor } from "@/lib/settings/types";
import { Section, SettingsHeader, UserAvatar } from "./SettingsKit";

const colors: AvatarColor[] = ["violet", "sky", "emerald", "amber", "rose", "indigo"];
const colorFor = (id: string) => colors[parseInt(id.slice(-4), 16) % colors.length] ?? "indigo";

const roleLabels: Record<OrgRole, string> = {
  owner: "Owner",
  admin: "Admin",
  developer: "Developer",
  member: "Member",
  viewer: "Viewer",
};

/** Each row is ticked from the same permission map the services enforce. */
const permissions: { label: string; permission: Permission }[] = [
  { label: "View agents, workflows, tools, knowledge and runs", permission: "agents:read" },
  { label: "Run agents and workflows", permission: "runs:create" },
  { label: "Add knowledge, and change or delete your own", permission: "knowledge:write" },
  { label: "Create and edit agents and workflows, delete your own", permission: "agents:write" },
  { label: "Run tools directly and attach them to agents", permission: "tools:execute" },
  { label: "Cancel anyone's runs and manage anyone's knowledge", permission: "runs:manage_any" },
  { label: "Delete anyone's agents and workflows", permission: "agents:delete_any" },
  { label: "Install, configure and remove tools", permission: "tools:manage" },
  { label: "Manage members, invitations, workspaces and billing", permission: "members:manage" },
  { label: "Grant or remove the owner role", permission: "owners:manage" },
];

export function TeamSettings() {
  const router = useRouter();
  const user = useCurrentUser();
  const { organization } = useOrganization();
  const canManage = can(organization.role, "members:manage");
  const [members, setMembers] = useState<OrganizationMember[] | null>(null);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [query, setQuery] = useState("");
  const term = useDeferredValue(query.trim().toLowerCase());
  const [inviteOpen, setInviteOpen] = useState(false);
  const [removing, setRemoving] = useState<OrganizationMember | null>(null);
  /** Shown once: the server only keeps a hash of it. */
  const [link, setLink] = useState<{ email: string; url: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [nextMembers, nextInvitations] = await Promise.all([
        organizationsApi.members(organization.id),
        canManage ? organizationsApi.invitations(organization.id) : [],
      ]);
      setMembers(nextMembers);
      setInvitations(nextInvitations);
    } catch (error) {
      toast({ tone: "error", title: errorMessage(error) });
    }
  }, [organization.id, canManage]);

  useEffect(() => {
    void load();
  }, [load]);

  const apply = async (change: () => Promise<unknown>, done: string) => {
    try {
      await change();
      toast({ title: done });
    } catch (error) {
      toast({ tone: "error", title: errorMessage(error) });
    }
    await load();
    // Member count, and possibly your own role, changed.
    router.refresh();
  };

  const invite = async (email: string, role: Invitation["role"]) => {
    const created = await organizationsApi.invite(organization.id, email, role);
    setLink({ email: created.email, url: `${window.location.origin}/invite/${created.token}` });
    await load();
  };

  const leave = async (member: OrganizationMember) => {
    try {
      await organizationsApi.removeMember(organization.id, member.userId);
      window.location.assign("/dashboard");
    } catch (error) {
      toast({ tone: "error", title: errorMessage(error) });
    }
  };

  const visible = (members ?? []).filter((member) => !term || `${member.name} ${member.email} ${member.role}`.toLowerCase().includes(term));

  return (
    <>
      <SettingsHeader
        title="Team"
        description={`People in ${organization.name} and what they can do.`}
        actions={
          canManage ? (
            <button type="button" onClick={() => setInviteOpen(true)} className={buttonVariants()}>
              <UserPlus size={16} />
              Invite member
            </button>
          ) : undefined
        }
      />

      {link && (
        <Section
          title={`Invitation link for ${link.email}`}
          description="AgentFlow doesn't send email yet, so copy this and send it yourself. It works once, for that address only, for 7 days, and isn't shown again."
        >
          <div className="flex items-center gap-2 rounded-xl border border-border bg-muted/50 p-3.5">
            <code className="min-w-0 flex-1 truncate font-mono text-xs">{link.url}</code>
            <CopyButton value={link.url} label="Copy invitation link" />
          </div>
        </Section>
      )}

      <Section title="Members" description={members ? `${members.length} in this organization` : "Loading…"}>
        <SearchInput value={query} onChange={setQuery} placeholder="Search by name or email…" label="Search members" className="mb-4 sm:w-64" />
        {members && visible.length === 0 ? (
          <EmptyState icon={Users} title="No members match" description="Try a different search." className="py-10" />
        ) : (
          <ul className="-mx-5 divide-y divide-border border-y border-border sm:-mx-6">
            {visible.map((member) => {
              const you = member.userId === user.id;
              // Admins manage everyone except owners; only owners manage owners.
              const editable = canAssignRole(organization.role, member.role, member.role);
              return (
                <li key={member.userId} className="flex flex-wrap items-center gap-3 px-5 py-3.5 sm:flex-nowrap sm:px-6">
                  <UserAvatar name={member.name} email={member.email} color={colorFor(member.userId)} />
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 text-sm font-medium">
                      <span className="truncate">{member.name}</span>
                      {you && <span className="shrink-0 rounded-md bg-primary-soft px-1.5 py-0.5 text-[10px] font-bold text-primary-soft-foreground">You</span>}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {member.email} · Joined <RelativeTime iso={member.joinedAt} />
                    </p>
                  </div>
                  <div className="ml-12 flex items-center gap-2 sm:ml-0">
                    {editable ? (
                      <Select
                        aria-label={`Role for ${member.name}`}
                        value={member.role}
                        onChange={(event) =>
                          void apply(() => organizationsApi.changeRole(organization.id, member.userId, event.target.value as OrgRole), "Role updated")
                        }
                        className="w-32 [&_select]:h-9 [&_select]:text-xs"
                      >
                        {ORG_ROLES.filter((role) => canAssignRole(organization.role, member.role, role)).map((role) => (
                          <option key={role} value={role}>
                            {roleLabels[role]}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <span className="rounded-lg bg-muted px-2.5 py-1.5 text-xs font-semibold">{roleLabels[member.role]}</span>
                    )}
                    {(you || editable) && (
                      <button
                        type="button"
                        aria-label={you ? "Leave organization" : `Remove ${member.name}`}
                        title={you ? "Leave organization" : "Remove"}
                        onClick={() => setRemoving(member)}
                        className={buttonVariants({ variant: "ghost", size: "sm", className: "text-danger" })}
                      >
                        {you ? <LogOut size={14} /> : <Trash2 size={14} />}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      {canManage && invitations.length > 0 && (
        <Section title="Pending invitations">
          <ul className="-mx-5 divide-y divide-border border-y border-border sm:-mx-6">
            {invitations.map((invitation) => (
              <li key={invitation.id} className="flex flex-wrap items-center gap-3 px-5 py-3.5 sm:px-6">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{invitation.email}</p>
                  <p className="text-xs text-muted-foreground">
                    {roleLabels[invitation.role]} · Invited <RelativeTime iso={invitation.createdAt} />
                    {new Date(invitation.expiresAt) < new Date() && " · Expired"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void invite(invitation.email, invitation.role).catch((error) => toast({ tone: "error", title: errorMessage(error) }))}
                  className={buttonVariants({ variant: "secondary", size: "sm" })}
                >
                  <RefreshCw size={14} />
                  New link
                </button>
                <button
                  type="button"
                  aria-label={`Revoke invitation for ${invitation.email}`}
                  title="Revoke"
                  onClick={() => {
                    setLink(null);
                    void apply(() => organizationsApi.revokeInvitation(organization.id, invitation.id), "Invitation revoked");
                  }}
                  className={buttonVariants({ variant: "ghost", size: "sm" })}
                >
                  <X size={14} />
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title="Roles & permissions" description="Roles apply to every workspace in the organization.">
        <div className="-mx-5 overflow-x-auto sm:-mx-6">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="border-y border-border bg-muted/50 text-xs text-muted-foreground">
                <th scope="col" className="px-5 py-2.5 text-left font-medium sm:px-6">
                  Permission
                </th>
                {ORG_ROLES.map((role) => (
                  <th key={role} scope="col" className="px-3 py-2.5 text-center font-medium last:pr-5 sm:last:pr-6">
                    {roleLabels[role]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {permissions.map((permission) => (
                <tr key={permission.label}>
                  <th scope="row" className="px-5 py-2.5 text-left font-normal sm:px-6">
                    {permission.label}
                  </th>
                  {ORG_ROLES.map((role) => (
                    <td key={role} className="px-3 py-2.5 text-center last:pr-5 sm:last:pr-6">
                      {can(role, permission.permission) ? (
                        <Check size={15} className="mx-auto text-success" aria-label="Allowed" />
                      ) : (
                        <Minus size={15} className="mx-auto text-subtle-foreground" aria-label="Not allowed" />
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      {inviteOpen && <InviteDialog onClose={() => setInviteOpen(false)} onInvite={invite} />}

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={removing?.userId === user.id ? `Leave ${organization.name}?` : `Remove ${removing?.name ?? "member"}?`}
        description="Access to every workspace in this organization ends immediately. What they created stays."
        confirmLabel={removing?.userId === user.id ? "Leave" : "Remove member"}
        onConfirm={() => {
          if (!removing) return;
          if (removing.userId === user.id) void leave(removing);
          else void apply(() => organizationsApi.removeMember(organization.id, removing.userId), "Member removed");
        }}
      />
    </>
  );
}

function InviteDialog({
  onClose,
  onInvite,
}: {
  onClose: () => void;
  onInvite: (email: string, role: Invitation["role"]) => Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Invitation["role"]>("member");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await onInvite(email, role);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Invite member"
      description="You'll get a link to send them. They accept it signed in with this email address."
      footer={
        <>
          <button type="button" onClick={onClose} className={buttonVariants({ variant: "secondary" })}>
            Cancel
          </button>
          <button type="submit" form="invite-form" disabled={busy || !email.trim()} className={cn(buttonVariants())}>
            <MailPlus size={15} />
            Create invitation
          </button>
        </>
      }
    >
      <form id="invite-form" noValidate onSubmit={submit} className="space-y-4">
        <Field label="Email address" htmlFor="invite-email" error={error}>
          <input id="invite-email" type="email" autoFocus value={email} onChange={(event) => setEmail(event.target.value)} className={inputClass} />
        </Field>
        <Field label="Role" htmlFor="invite-role">
          <Select id="invite-role" value={role} onChange={(event) => setRole(event.target.value as Invitation["role"])}>
            {INVITABLE_ROLES.map((item) => (
              <option key={item} value={item}>
                {roleLabels[item]}
              </option>
            ))}
          </Select>
        </Field>
      </form>
    </Dialog>
  );
}
