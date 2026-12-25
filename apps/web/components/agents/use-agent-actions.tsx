"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Archive, ArchiveRestore, Copy, History, Pencil, Play, Trash2, Workflow } from "lucide-react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import type { MenuItem } from "@/components/ui/DropdownMenu";
import { usePermissions } from "@/lib/organizations/permissions";
import { agentStore, reportError } from "@/lib/agents/store";
import type { Agent } from "@/lib/agents/types";
import { toast } from "@/lib/toast";

/** Shared CRUD actions for agent cards, rows and pages. */
export function useAgentActions() {
  const router = useRouter();
  const { can, canOn } = usePermissions();
  const [deleteTarget, setDeleteTarget] = useState<Agent | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const setStatus = (agent: Agent, status: Agent["status"], done: () => void) =>
    agentStore.update(agent.id, { status }).then(done, (error) => reportError(`Could not update ${agent.name}`, error));

  const toggleActive = (agent: Agent) => {
    const status = agent.status === "active" ? "inactive" : "active";
    void setStatus(agent, status, () =>
      toast({
        tone: "info",
        title: status === "active" ? `${agent.name} is live` : `${agent.name} paused`,
        description: status === "active" ? "The agent will now accept runs." : "New runs are paused until you re-enable it.",
      }),
    );
  };

  const setArchived = (agent: Agent, archived: boolean) => {
    const previous = agent.status;
    void setStatus(agent, archived ? "archived" : "inactive", () =>
      toast({
        tone: "info",
        title: archived ? `${agent.name} archived` : `${agent.name} restored`,
        action: { label: "Undo", onClick: () => void setStatus(agent, previous, () => {}) },
      }),
    );
  };

  const requestDelete = (agent: Agent) => {
    setDeleteTarget(agent);
    setDeleteOpen(true);
  };

  const menuItems = (agent: Agent, options: { includeOpen?: boolean } = {}): MenuItem[] => {
    const history = { label: "Versions and evaluations", icon: History, onSelect: () => router.push(`/agents/${agent.id}/history`) };
    if (!can("agents:write")) return [history];
    return [
    history,
    ...(options.includeOpen === false
      ? []
      : [{ label: "Open builder", icon: Workflow, onSelect: () => router.push(`/agents/${agent.id}/builder`) }]),
    { label: "Run agent", icon: Play, onSelect: () => router.push(`/runs?new=${agent.id}`) },
    { label: "Edit details", icon: Pencil, onSelect: () => router.push(`/agents/${agent.id}/edit`) },
    {
      label: "Duplicate",
      icon: Copy,
      onSelect: () => {
        void agentStore.duplicate(agent.id).then(
          (copy) => copy && toast({ title: "Agent duplicated", description: `“${copy.name}” was saved as a draft.` }),
          (error) => reportError("Could not duplicate the agent", error),
        );
      },
    },
    agent.status === "archived"
      ? { label: "Restore", icon: ArchiveRestore, onSelect: () => setArchived(agent, false) }
      : { label: "Archive", icon: Archive, onSelect: () => setArchived(agent, true) },
    ...(canOn(agent.ownerId, "agents:delete_any")
      ? ["separator" as const, { label: "Delete", icon: Trash2, danger: true, onSelect: () => requestDelete(agent) }]
      : []),
    ];
  };

  const dialog = (
    <ConfirmDialog
      open={deleteOpen}
      onOpenChange={setDeleteOpen}
      title={`Delete “${deleteTarget?.name ?? "agent"}”?`}
      description="This permanently removes the agent, its versions, workflow and settings."
      confirmLabel="Delete agent"
      onConfirm={() => {
        if (!deleteTarget) return;
        const { id, name } = deleteTarget;
        void agentStore.remove(id).then(
          () => toast({ title: "Agent deleted", description: `“${name}” was removed.` }),
          (error) => reportError(`Could not delete ${name}`, error),
        );
      }}
    />
  );

  return { menuItems, toggleActive, requestDelete, dialog };
}
