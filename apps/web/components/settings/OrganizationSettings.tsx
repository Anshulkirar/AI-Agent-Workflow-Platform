"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Archive, ArchiveRestore, ArrowRight, Pencil, Plus } from "lucide-react";
import type { Workspace } from "@agentflow/types";
import { CreateOrganizationForm } from "@/components/organizations/CreateOrganizationForm";
import { buttonVariants } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass } from "@/components/ui/Field";
import { usePermissions } from "@/lib/organizations/permissions";
import { errorMessage, organizationsApi } from "@/lib/organizations/api";
import { useOrganization } from "@/lib/organizations/context";
import { openWorkspace } from "@/lib/organizations/switch";
import { toast } from "@/lib/toast";
import { SaveBar, Section, SettingsHeader, useDraft } from "./SettingsKit";

export function OrganizationSettings() {
  const router = useRouter();
  const { organization, workspace: current } = useOrganization();
  const { can } = usePermissions();
  const canManage = can("workspaces:manage");
  const { draft, patch, dirty, reset } = useDraft({ name: organization.name, slug: organization.slug });
  const [editing, setEditing] = useState<Workspace | "new" | null>(null);
  const [archiving, setArchiving] = useState<Workspace | null>(null);

  const active = organization.workspaces.filter((item) => !item.archivedAt);

  /** Runs a change, then re-reads the organizations from the server. */
  const apply = async (change: () => Promise<unknown>, done: string) => {
    try {
      await change();
      toast({ title: done });
      router.refresh();
    } catch (error) {
      toast({ tone: "error", title: errorMessage(error) });
    }
  };

  const setArchived = async (workspace: Workspace, archived: boolean) => {
    const change = () => organizationsApi.updateWorkspace(organization.id, workspace.id, { archived });
    if (!archived || workspace.id !== current.id) {
      return apply(change, archived ? "Workspace archived" : "Workspace restored");
    }
    try {
      await change();
      // The workspace on screen is gone: move to one that still exists.
      openWorkspace(active.find((item) => item.id !== workspace.id)!.id, "/settings/organization");
    } catch (error) {
      toast({ tone: "error", title: errorMessage(error) });
    }
  };

  return (
    <>
      <SettingsHeader
        title="Organization"
        description="An organization owns its members, workspaces and everything built inside them."
      />

      <Section title="General" description={canManage ? undefined : "Only owners and admins can change these."}>
        <div className="grid gap-5 md:grid-cols-2">
          <Field label="Organization name" htmlFor="org-name">
            <input
              id="org-name"
              value={draft.name}
              disabled={!canManage}
              onChange={(event) => patch({ name: event.target.value })}
              className={inputClass}
            />
          </Field>
          <Field label="URL name" htmlFor="org-slug" hint="3–32 lowercase letters, numbers or dashes.">
            <input
              id="org-slug"
              value={draft.slug}
              disabled={!canManage}
              onChange={(event) => patch({ slug: event.target.value.toLowerCase().replace(/\s+/g, "-") })}
              className={inputClass}
            />
          </Field>
        </div>
      </Section>

      <Section
        title="Workspaces"
        description="Agents, workflows, tools, knowledge and runs belong to one workspace. Every member of the organization can open each of them."
        action={
          canManage ? (
            <button type="button" onClick={() => setEditing("new")} className={buttonVariants({ size: "sm" })}>
              <Plus size={14} />
              New workspace
            </button>
          ) : undefined
        }
      >
        <ul className="-mx-5 divide-y divide-border border-y border-border sm:-mx-6">
          {organization.workspaces.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-3 px-5 py-3.5 sm:px-6">
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-2 text-sm font-medium">
                  <span className="truncate">{item.name}</span>
                  {item.id === current.id && (
                    <span className="rounded-md bg-primary-soft px-1.5 py-0.5 text-[10px] font-bold text-primary-soft-foreground">
                      Open
                    </span>
                  )}
                  {item.archivedAt && (
                    <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                      Archived
                    </span>
                  )}
                </p>
                {item.description && <p className="truncate text-xs text-muted-foreground">{item.description}</p>}
              </div>
              <div className="flex gap-1.5">
                {!item.archivedAt && item.id !== current.id && (
                  <button type="button" onClick={() => openWorkspace(item.id)} className={buttonVariants({ variant: "secondary", size: "sm" })}>
                    Open
                    <ArrowRight size={14} />
                  </button>
                )}
                {canManage && (
                  <>
                    <button type="button" aria-label={`Rename ${item.name}`} title="Rename" onClick={() => setEditing(item)} className={buttonVariants({ variant: "ghost", size: "sm" })}>
                      <Pencil size={14} />
                    </button>
                    {item.archivedAt ? (
                      <button type="button" aria-label={`Restore ${item.name}`} title="Restore" onClick={() => void setArchived(item, false)} className={buttonVariants({ variant: "ghost", size: "sm" })}>
                        <ArchiveRestore size={14} />
                      </button>
                    ) : (
                      <button type="button" aria-label={`Archive ${item.name}`} title="Archive" disabled={active.length <= 1} onClick={() => setArchiving(item)} className={buttonVariants({ variant: "ghost", size: "sm" })}>
                        <Archive size={14} />
                      </button>
                    )}
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="New organization" description="A separate tenant with its own members and data. You'll be its owner.">
        <CreateOrganizationForm />
      </Section>

      {editing && (
        <WorkspaceDialog
          workspace={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSave={async (name, description) => {
            if (editing === "new") await organizationsApi.createWorkspace(organization.id, name, description);
            else await organizationsApi.updateWorkspace(organization.id, editing.id, { name, description });
            setEditing(null);
            toast({ title: "Workspace saved" });
            router.refresh();
          }}
        />
      )}

      <ConfirmDialog
        open={archiving !== null}
        onOpenChange={(open) => !open && setArchiving(null)}
        title={`Archive ${archiving?.name ?? "workspace"}?`}
        description="Nobody can open it or run anything in it while it's archived. Nothing is deleted, and you can restore it."
        confirmLabel="Archive workspace"
        onConfirm={() => {
          if (archiving) void setArchived(archiving, true);
        }}
      />

      <SaveBar
        dirty={dirty && canManage}
        onSave={() => void apply(() => organizationsApi.update(organization.id, draft), "Organization saved")}
        onDiscard={reset}
      />
    </>
  );
}

function WorkspaceDialog({
  workspace,
  onClose,
  onSave,
}: {
  workspace: Workspace | null;
  onClose: () => void;
  onSave: (name: string, description: string) => Promise<void>;
}) {
  const [name, setName] = useState(workspace?.name ?? "");
  const [description, setDescription] = useState(workspace?.description ?? "");
  const [error, setError] = useState<string>();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await onSave(name, description);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={workspace ? "Edit workspace" : "New workspace"}
      description="Use workspaces to separate teams, products or environments."
      footer={
        <>
          <button type="button" onClick={onClose} className={buttonVariants({ variant: "secondary" })}>
            Cancel
          </button>
          <button type="submit" form="workspace-form" disabled={!name.trim()} className={buttonVariants()}>
            Save
          </button>
        </>
      }
    >
      <form id="workspace-form" noValidate onSubmit={submit} className="space-y-4">
        <Field label="Name" htmlFor="workspace-name" error={error}>
          <input id="workspace-name" autoFocus value={name} onChange={(event) => setName(event.target.value)} className={inputClass} />
        </Field>
        <Field label="Description" htmlFor="workspace-description" hint="Optional.">
          <input id="workspace-description" value={description} onChange={(event) => setDescription(event.target.value)} className={inputClass} />
        </Field>
      </form>
    </Dialog>
  );
}
