"use client";

import { useHydrated } from "@/components/ui/use-hydrated";
import { useAgentList } from "@/lib/agents/store";
import { AgentLoadError, AgentNotFound, AgentPageSkeleton } from "../AgentNotFound";
import { AgentWizard } from "./AgentWizard";
import { toDraft, type StepId } from "./wizard-config";

export function EditAgent({ id, initialStep }: { id: string; initialStep?: StepId }) {
  const hydrated = useHydrated();
  const { items, status, error } = useAgentList();
  const agent = items.find((item) => item.id === id);

  if (!hydrated || (!agent && status === "loading")) return <AgentPageSkeleton />;
  if (!agent && status === "error") return <AgentLoadError message={error} />;
  if (!agent) return <AgentNotFound />;

  return (
    <AgentWizard
      key={agent.id}
      mode="edit"
      agentId={agent.id}
      initial={toDraft(agent)}
      initialStep={initialStep}
    />
  );
}
