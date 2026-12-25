"use client";

import { useCallback, useEffect, useState } from "react";
import { Breadcrumbs } from "@/components/ui/Breadcrumbs";
import { historyApi, type AgentVersion, type AuditEvent } from "@/lib/agents/history";
import { reportError, useAgent } from "@/lib/agents/store";
import { cn } from "@/lib/cn";
import { usePermissions } from "@/lib/organizations/permissions";
import { useCurrentUser } from "@/lib/auth/current-user";
import { formatDateTime } from "@/lib/runs/format";
import { Evaluations } from "./Evaluations";
import { Versions } from "./Versions";

const tabs = ["Versions", "Evaluations", "Activity"] as const;

export function AgentHistory({ id }: { id: string }) {
  const agent = useAgent(id);
  const { can } = usePermissions();
  const { id: userId } = useCurrentUser();
  const [tab, setTab] = useState<(typeof tabs)[number]>("Versions");
  const [versions, setVersions] = useState<AgentVersion[] | null>(null);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setVersions(await historyApi.versions(id));
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Request failed.");
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (tab === "Activity") historyApi.audit(id).then(setEvents, (failure) => reportError("Could not load the activity", failure));
  }, [id, tab]);

  return (
    <div className="space-y-5">
      <header>
        <Breadcrumbs items={[{ label: "Agents", href: "/agents" }, { label: agent?.name ?? "Agent" }, { label: "History" }]} />
        <h1 className="mt-2 text-2xl font-bold tracking-tight">Versions and evaluations</h1>
      </header>
      <div role="tablist" aria-label="History sections" className="flex gap-1 border-b border-border">
        {tabs.map((item) => (
          <button key={item} type="button" role="tab" aria-selected={tab === item} onClick={() => setTab(item)} className={cn("px-3 pb-2.5 text-sm font-semibold", tab === item ? "border-b-2 border-primary text-primary" : "text-muted-foreground")}>
            {item}
          </button>
        ))}
      </div>

      {error ? (
        <p role="alert" className="text-sm text-danger">{error}</p>
      ) : !versions ? (
        <div aria-busy="true" className="h-40 animate-pulse rounded-2xl bg-muted" />
      ) : tab === "Versions" ? (
        <Versions agentId={id} versions={versions} canWrite={can("agents:write")} userId={userId} onChanged={load} />
      ) : tab === "Evaluations" ? (
        <Evaluations agentId={id} versions={versions} canWrite={can("agents:write")} canRun={can("runs:create")} />
      ) : (
        <ul className="space-y-1.5">
          {!events.length && <li className="text-sm text-muted-foreground">No recorded changes yet.</li>}
          {events.map((event) => (
            <li key={event.id} className="rounded-xl border border-border px-3 py-2 text-sm">
              <span className="font-medium">{event.action.replace(/[._]/g, " ")}</span>
              <span className="text-muted-foreground"> · {event.actorId === userId ? "you" : "a colleague"} · {formatDateTime(event.createdAt)}</span>
              <span className="block break-all text-xs text-subtle-foreground">
                {Object.entries(event.details).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`).join(" · ")}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
