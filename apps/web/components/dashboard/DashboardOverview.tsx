"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Bot, CircleCheck, CirclePlay, Plus, Workflow } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { ProfileFirstName } from "@/components/settings/ProfileName";
import { usePermissions } from "@/lib/organizations/permissions";
import { tenantHeaders } from "@/lib/organizations/tenant";

type ApiAgent = { id: string; name: string; runs?: number; successRate?: number };
type ApiRun = {
  id: string;
  source?: { type?: string; name?: string };
  status?: string;
  createdAt?: string;
  durationMs?: number;
};

type DashboardData = {
  agents: ApiAgent[];
  workflows: unknown[];
  tools: unknown[];
  knowledge: unknown[];
  runs: ApiRun[];
};

async function apiGet(path: string) {
  const response = await fetch(`/api/v1/${path}`, { credentials: "include", cache: "no-store", headers: tenantHeaders() });
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return response.json();
}

export default function DashboardOverview() {
  const { can } = usePermissions();
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    Promise.all([
      apiGet("agents"),
      apiGet("workflows"),
      apiGet("tools"),
      apiGet("knowledge"),
      apiGet("runs"),
    ])
      .then(([agents, workflows, tools, knowledge, runs]) => {
        if (active) setData({ agents, workflows, tools, knowledge, runs });
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : "Unable to load dashboard.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  const runs = data?.runs ?? [];
  const completed = runs.filter((run) => run.status === "completed").length;
  const successRate = runs.length ? Math.round((completed / runs.length) * 100) : 0;
  const stats = [
    { label: "Agents", value: data?.agents.length ?? 0, icon: Bot },
    { label: "Workflows", value: data?.workflows.length ?? 0, icon: Workflow },
    { label: "Runs", value: runs.length, icon: CirclePlay },
    { label: "Success rate", value: `${successRate}%`, icon: CircleCheck },
  ];
  const topAgents = [...(data?.agents ?? [])].sort((a, b) => (b.runs ?? 0) - (a.runs ?? 0)).slice(0, 5);

  return (
    <div className="space-y-6">
      <section className="flex flex-col justify-between gap-4 animate-fade-up sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-bold tracking-tight sm:text-[28px]">
            Welcome back, <ProfileFirstName />! <span aria-hidden>👋</span>
          </h1>
          <p className="mt-1.5 text-sm text-muted-foreground">Your workspace activity from live services.</p>
        </div>
        {can("agents:write") && (
          <Link href="/agents/new" className={buttonVariants({ className: "self-start sm:self-auto" })}>
            <Plus size={16} /> Create Agent
          </Link>
        )}
      </section>

      {loading && <div className="rounded-2xl border border-border bg-card p-6 text-sm text-muted-foreground">Loading live dashboard…</div>}
      {error && <div role="alert" className="rounded-2xl border border-danger/30 bg-danger/5 p-6 text-sm text-danger">{error}</div>}

      {data && (
        <>
          <section aria-label="Workspace statistics" className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {stats.map(({ label, value, icon: Icon }) => (
              <article key={label} className="rounded-2xl border border-border bg-card p-5">
                <div className="flex items-start justify-between">
                  <p className="text-sm font-medium text-muted-foreground">{label}</p>
                  <span className="flex size-9 items-center justify-center rounded-xl bg-primary-soft text-primary-soft-foreground">
                    <Icon size={18} />
                  </span>
                </div>
                <p className="mt-3 text-[28px] font-bold leading-none">{value}</p>
              </article>
            ))}
          </section>

          <div className="grid grid-cols-1 gap-6 xl:grid-cols-[1.25fr_1fr]">
            <section className="rounded-2xl border border-border bg-card p-5">
              <h2 className="text-sm font-semibold">Recent runs</h2>
              {runs.length === 0 ? (
                <p className="mt-6 text-sm text-muted-foreground">No runs yet.</p>
              ) : (
                <ul className="mt-4 space-y-3">
                  {runs.slice(0, 8).map((run) => (
                    <li key={run.id} className="flex items-center justify-between gap-3 rounded-xl border border-border p-3">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{run.source?.name ?? run.source?.type ?? "Run"}</p>
                        <p className="text-xs text-muted-foreground">{run.createdAt ? new Date(run.createdAt).toLocaleString() : run.id}</p>
                      </div>
                      <span className="text-xs capitalize text-muted-foreground">{run.status ?? "unknown"}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className="rounded-2xl border border-border bg-card p-5">
              <h2 className="text-sm font-semibold">Top agents</h2>
              {topAgents.length === 0 ? (
                <p className="mt-6 text-sm text-muted-foreground">No agents yet.</p>
              ) : (
                <ul className="mt-4 space-y-3">
                  {topAgents.map((agent) => (
                    <li key={agent.id} className="flex items-center justify-between gap-3 text-sm">
                      <span className="truncate">{agent.name}</span>
                      <span className="text-muted-foreground">{agent.runs ?? 0} runs</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
