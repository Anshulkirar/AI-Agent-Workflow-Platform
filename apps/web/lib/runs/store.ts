import { useCallback, useEffect, useRef, useState } from "react";
import { createRemoteList } from "@/lib/agents/remote-list";
import { activeWorkspaceId } from "@/lib/organizations/tenant";
import { runsApi, RunsApiError } from "./api";
import type { Run } from "./types";

const POLL_MS = 2000;

export const isActive = (run: Run) => run.status === "queued" || run.status === "running" || run.status === "waiting";

const runs = createRemoteList<Run>(async () => {
  // Runs used to be simulated and kept in the browser. Drop that copy.
  for (const key of Object.keys(window.localStorage)) {
    if (key.startsWith("agentflow-runs-v1")) window.localStorage.removeItem(key);
  }
  return runsApi.list();
});

/** Calls `tick` every two seconds while enabled, one at a time, pausing in a hidden tab. */
function usePolling(enabled: boolean, tick: () => Promise<unknown>) {
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer = window.setTimeout(async function poll() {
      if (!document.hidden) await tick().catch(() => {});
      if (!stopped) timer = window.setTimeout(poll, POLL_MS);
    }, POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [enabled, tick]);
}

/** The workspace's latest runs, refreshed while any of them is still going. */
export function useRunList() {
  const state = runs.useList();
  usePolling(state.items.some(isActive), runs.load);
  return { ...state, reload: runs.load };
}

export function useRuns() {
  return useRunList().items;
}

type Detail = { key: string; run: Run | null; error: string | null; missing: boolean };

/** One run with its steps, polled until it finishes. */
export function useRun(id: string) {
  const key = `${activeWorkspaceId() ?? ""}:${id}`;
  const [detail, setDetail] = useState<Detail>({ key, run: null, error: null, missing: false });
  const latest = useRef(key);
  latest.current = key;

  const load = useCallback(async () => {
    try {
      const run = await runsApi.get(id);
      if (latest.current === key) setDetail({ key, run, error: null, missing: false });
    } catch (error) {
      if (latest.current !== key) return;
      // Another workspace's run answers 404, exactly like one that does not exist.
      const missing = error instanceof RunsApiError && (error.status === 404 || error.status === 400);
      const message = error instanceof Error ? error.message : "Request failed.";
      setDetail((current) => ({ key, run: current.key === key && !missing ? current.run : null, error: message, missing }));
    }
  }, [id, key]);

  useEffect(() => {
    void load();
  }, [load]);

  const current = detail.key === key ? detail : { key, run: null, error: null, missing: false };
  usePolling(current.run !== null && isActive(current.run), load);

  return { run: current.run, error: current.error, missing: current.missing, reload: load };
}

const upsert = (run: Run) => runs.change((items) => [run, ...items.filter((item) => item.id !== run.id)]);

export async function startRun(source: { type: "agent" | "workflow"; id: string }, input: string) {
  const run = await runsApi.create({ sourceType: source.type, sourceId: source.id, input });
  upsert(run);
  return run;
}

export async function retryRun(id: string) {
  const run = await runsApi.retry(id);
  upsert(run);
  return run;
}

export async function cancelRun(id: string) {
  await runsApi.cancel(id);
  await runs.load();
}
