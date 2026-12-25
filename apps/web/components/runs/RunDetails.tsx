"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ArrowLeft, Copy, Download, ExternalLink, LoaderCircle, RotateCcw, Share2, Square } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { Breadcrumbs } from "@/components/ui/Breadcrumbs";
import { CopyButton, copyText } from "@/components/ui/CopyButton";
import { DropdownMenu } from "@/components/ui/DropdownMenu";
import { useHydrated } from "@/components/ui/use-hydrated";
import { useNow } from "@/components/ui/use-now";
import { usePermissions } from "@/lib/organizations/permissions";
import { cn } from "@/lib/cn";
import { downloadFile } from "@/lib/download";
import { formatDuration, triggerLabels } from "@/lib/runs/format";
import { cancelRun, isActive, retryRun, useRun, useRuns } from "@/lib/runs/store";
import type { Run } from "@/lib/runs/types";
import { toast } from "@/lib/toast";
import { RunInputOutput } from "./RunInputOutput";
import { RunLogs } from "./RunLogs";
import { RunMetrics } from "./RunMetrics";
import { RunOverview } from "./RunOverview";
import { runTabs as tabs, type RunTab } from "./run-tabs";
import { RunSteps } from "./RunSteps";
import { RunSourceAvatar, RunStatusBadge, sourceHref, useSourceExists } from "./RunVisuals";


export function RunDetailsPage({ id, initialTab }: { id: string; initialTab?: RunTab }) {
  const hydrated = useHydrated();
  const { run, error, missing, reload } = useRun(id);

  if (!hydrated || (!run && !error)) {
    return (
      <div aria-busy="true" aria-label="Loading run" className="space-y-6">
        <div className="h-8 w-56 animate-pulse rounded-lg bg-muted" />
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {[0, 1, 2, 3].map((item) => (
            <div key={item} className="h-24 animate-pulse rounded-2xl bg-muted" />
          ))}
        </div>
        <div className="h-96 animate-pulse rounded-2xl bg-muted" />
      </div>
    );
  }

  if (!run && !missing) {
    return (
      <div role="alert" className="flex flex-col items-center rounded-2xl border border-dashed border-border px-6 py-20 text-center">
        <h1 className="text-lg font-semibold">Could not load this run</h1>
        <p className="mt-1 max-w-sm text-sm text-muted-foreground">{error}</p>
        <button type="button" onClick={() => void reload()} className={buttonVariants({ variant: "secondary", className: "mt-6" })}>
          Try again
        </button>
      </div>
    );
  }

  if (!run) {
    return (
      <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border px-6 py-20 text-center animate-fade-in">
        <h1 className="text-lg font-semibold">Run not found</h1>
        <p className="mt-1 max-w-sm text-sm text-muted-foreground">It does not exist in this workspace.</p>
        <Link href="/runs" className={buttonVariants({ variant: "secondary", className: "mt-6" })}>
          <ArrowLeft size={16} />
          Back to runs
        </Link>
      </div>
    );
  }

  return (
    <>
      {error && (
        <p role="alert" className="mb-4 rounded-xl border border-danger/30 bg-danger-soft px-4 py-2.5 text-sm text-danger">
          Live updates are failing: {error} Retrying…
        </p>
      )}
      <RunDetails key={run.id} run={run} initialTab={initialTab} reload={reload} />
    </>
  );
}

function RunDetails({ run, initialTab = "overview", reload }: { run: Run; initialTab?: RunTab; reload: () => Promise<void> }) {
  const router = useRouter();
  const { can, canOn } = usePermissions();
  const canStart = can("runs:create");
  const [tab, setTabState] = useState<RunTab>(initialTab);
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(run.steps.filter((step) => step.status === "failed").map((step) => step.id)),
  );
  const [busy, setBusy] = useState(false);
  const running = isActive(run);
  const now = useNow(running, 200);
  const elapsedMs = running ? now - new Date(run.startedAt).getTime() : run.durationMs;
  const sourceExists = useSourceExists(run.source);
  const current = run.steps.find((step) => step.status === "running");

  const setTab = (next: RunTab) => {
    setTabState(next);
    const url = new URL(window.location.href);
    if (next === "overview") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(null, "", url);
  };

  const selectStep = (stepId: string) => {
    setExpanded(new Set([stepId]));
    setTab("steps");
  };

  const fail = (title: string, error: unknown) =>
    toast({ tone: "error", title, description: error instanceof Error ? error.message : undefined }, 8000);

  const handleRerun = async () => {
    setBusy(true);
    try {
      const next = await retryRun(run.id);
      router.push(`/runs/${next.id}`);
    } catch (error) {
      fail("Could not start the run again", error);
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    setBusy(true);
    try {
      await cancelRun(run.id);
      toast({ tone: "info", title: "Run cancelled" });
    } catch (error) {
      fail("Could not cancel the run", error);
    }
    await reload();
    setBusy(false);
  };

  const share = async () => {
    if (await copyText(window.location.href)) toast({ tone: "info", title: "Link copied", description: "Anyone in your workspace can open this run." });
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-col justify-between gap-4 animate-fade-up lg:flex-row lg:items-end">
        <div className="min-w-0">
          <Breadcrumbs items={[{ label: "Runs", href: "/runs" }, { label: run.id }]} />
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight sm:text-[28px]">Run Details</h1>
            <RunStatusBadge status={run.status} className="text-xs" />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-muted-foreground">
            <span className="flex items-center font-mono text-xs">
              {run.id}
              <CopyButton value={run.id} label="Copy run ID" className="p-1" />
            </span>
            <span aria-hidden>·</span>
            <span className="flex items-center gap-2">
              <RunSourceAvatar source={run.source} />
              {sourceExists ? (
                <Link href={sourceHref(run.source)} className="font-medium text-foreground hover:text-primary">
                  {run.source.name}
                </Link>
              ) : (
                <span className="font-medium text-foreground">{run.source.name}</span>
              )}
              <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] capitalize">{run.source.type}</span>
            </span>
            <span aria-hidden>·</span>
            <span>{triggerLabels[run.trigger]}</span>
            {run.parentRunId && (
              <Link href={`/runs/${run.parentRunId}`} className="font-medium text-primary hover:underline">
                Parent run
              </Link>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {!canStart ? null : running ? (
            canOn(run.userId, "runs:manage_any") && (
              <button type="button" onClick={handleCancel} disabled={busy} className={buttonVariants({ variant: "secondary", className: "text-danger" })}>
                <Square size={14} className="fill-current" />
                Cancel run
              </button>
            )
          ) : (
            <button type="button" onClick={handleRerun} disabled={busy} className={buttonVariants()}>
              <RotateCcw size={16} />
              {run.status === "success" ? "Run again" : "Retry"}
            </button>
          )}
          <button type="button" onClick={share} className={buttonVariants({ variant: "secondary" })}>
            <Share2 size={16} />
            Share
          </button>
          <DropdownMenu
            label="More run actions"
            items={[
              {
                label: "Download JSON",
                icon: Download,
                onSelect: () => downloadFile(`${run.id}.json`, JSON.stringify(run, null, 2), "application/json"),
              },
              { label: "Copy run ID", icon: Copy, onSelect: () => void copyText(run.id) },
              ...(sourceExists
                ? [{ label: `Open ${run.source.type}`, icon: ExternalLink, onSelect: () => router.push(sourceHref(run.source)) }]
                : []),
            ]}
          />
        </div>
      </header>

      {running && (
        <div className="rounded-2xl border border-primary/30 bg-primary-soft/60 p-4 animate-fade-in" aria-live="polite">
          <div className="flex items-center justify-between gap-3 text-sm">
            <p className="flex min-w-0 items-center gap-2 font-medium text-primary-soft-foreground">
              <LoaderCircle size={16} className="shrink-0 animate-spin" />
              <span className="truncate">
                {run.status === "queued" ? "Queued" : run.status === "waiting" ? "Waiting for a delay, approval or sub-workflow" : (current?.name ?? "Running")}
              </span>
            </p>
            <span className="shrink-0 font-semibold tabular-nums text-primary-soft-foreground">{formatDuration(elapsedMs)}</span>
          </div>
        </div>
      )}

      <ChildRuns parentId={run.id} />

      <div role="tablist" aria-label="Run sections" className="-mx-1 flex gap-1 overflow-x-auto border-b border-border px-1">
        {tabs.map((item) => {
          const count = item.id === "logs" ? run.logs.length : item.id === "steps" ? run.steps.length : null;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`tab-${item.id}`}
              aria-selected={active}
              aria-controls={`panel-${item.id}`}
              onClick={() => setTab(item.id)}
              className={cn(
                "relative flex shrink-0 items-center gap-1.5 px-3 pb-3 pt-1 text-sm font-semibold transition-colors",
                active ? "text-primary" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {item.label}
              {count !== null && (
                <span className={cn("rounded-md px-1.5 text-[11px] tabular-nums", active ? "bg-primary-soft" : "bg-muted")}>
                  {count}
                </span>
              )}
              {active && <span className="absolute inset-x-1 -bottom-px h-0.5 rounded-full bg-primary" />}
            </button>
          );
        })}
      </div>

      <div key={tab} role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="animate-fade-in">
        {tab === "overview" && (
          <RunOverview run={run} elapsedMs={elapsedMs} onSelectStep={selectStep} onTab={setTab} onRerun={handleRerun} />
        )}
        {tab === "logs" && <RunLogs run={run} onSelectStep={selectStep} />}
        {tab === "steps" && (
          <RunSteps
            run={run}
            elapsedMs={elapsedMs}
            expanded={expanded}
            onToggle={(stepId) =>
              setExpanded((currentSet) => {
                const next = new Set(currentSet);
                if (next.has(stepId)) next.delete(stepId);
                else next.add(stepId);
                return next;
              })
            }
            onExpandAll={(open) => setExpanded(open ? new Set(run.steps.map((step) => step.id)) : new Set())}
          />
        )}
        {tab === "io" && <RunInputOutput run={run} />}
        {tab === "metrics" && <RunMetrics run={run} elapsedMs={elapsedMs} />}
      </div>

    </div>
  );
}

/** Runs that this run's sub-workflow, loop and agent nodes started, oldest first. */
function ChildRuns({ parentId }: { parentId: string }) {
  const children = useRuns().filter((item) => item.parentRunId === parentId).reverse();
  if (!children.length) return null;
  return (
    <section aria-label="Sub-runs" className="rounded-2xl border border-border p-4">
      <h2 className="text-sm font-semibold">Sub-runs ({children.length})</h2>
      <ul className="mt-2 max-h-56 space-y-1 overflow-y-auto">
        {children.map((child) => (
          <li key={child.id}>
            <Link href={`/runs/${child.id}`} className="flex items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-sm hover:bg-muted">
              <span className="truncate">{child.source.name}</span>
              <RunStatusBadge status={child.status} />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
