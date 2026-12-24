"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { LoaderCircle, Play } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { Dialog } from "@/components/ui/Dialog";
import { Select } from "@/components/ui/Field";
import { useAgentList } from "@/lib/agents/store";
import { startRun } from "@/lib/runs/store";

export function NewRunDialog({ open, onOpenChange, agentId }: { open: boolean; onOpenChange: (open: boolean) => void; agentId?: string }) {
  const router = useRouter();
  const { items, status, error: loadError } = useAgentList();
  const agents = items.filter((agent) => agent.status !== "archived");
  const [chosen, setChosen] = useState(agentId ?? "");
  const [input, setInput] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = agents.find((agent) => agent.id === chosen) ?? agents[0];

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || !input.trim() || starting) return;
    setStarting(true);
    setError(null);
    try {
      const run = await startRun({ type: "agent", id: selected.id }, input.trim());
      onOpenChange(false);
      router.push(`/runs/${run.id}`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The run could not be started.");
    } finally {
      setStarting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Run an agent" description="The agent runs on the server with its current settings.">
      <form onSubmit={submit} className="space-y-4">
        {status === "loading" ? (
          <p className="text-sm text-muted-foreground">Loading agents…</p>
        ) : status === "error" ? (
          <p role="alert" className="text-sm text-danger">Could not load agents: {loadError}</p>
        ) : !agents.length ? (
          <p className="text-sm text-muted-foreground">There are no agents to run yet. Create one first.</p>
        ) : (
          <>
            <label className="block space-y-1.5 text-sm font-medium">
              Agent
              <Select value={selected?.id ?? ""} onChange={(event) => setChosen(event.target.value)}>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </Select>
            </label>
            <label className="block space-y-1.5 text-sm font-medium">
              Input
              <textarea
                required
                rows={4}
                maxLength={100000}
                value={input}
                onChange={(event) => setInput(event.target.value)}
                placeholder="What should the agent do?"
                className="w-full rounded-xl border border-input bg-card px-3 py-2 text-sm font-normal outline-none focus:border-primary focus:ring-4 focus:ring-primary/15"
              />
            </label>
          </>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end">
          <button type="submit" disabled={!selected || !input.trim() || starting} className={buttonVariants()}>
            {starting ? <LoaderCircle size={16} className="animate-spin" /> : <Play size={16} />}
            {starting ? "Starting…" : "Start run"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
