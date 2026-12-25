"use client";

import { useCallback, useEffect, useState } from "react";
import type { AnalyticsReport, ApiErrorBody } from "@agentflow/types";
import { tenantHeaders } from "@/lib/organizations/tenant";

export type AnalyticsQuery = {
  from: string;
  to: string;
  workspaceId?: string;
  sourceType?: string;
  sourceId?: string;
  model?: string;
};

/** A calendar date (YYYY-MM-DD) in this browser's time zone, `daysAgo` days back. */
export function localDate(daysAgo = 0): string {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function fetchAnalytics(search: string, signal: AbortSignal): Promise<AnalyticsReport> {
  const response = await fetch(`/api/v1/runs/analytics?${search}`, { cache: "no-store", headers: tenantHeaders(), signal });
  if (response.ok) return (await response.json()) as AnalyticsReport;
  const body = (await response.json().catch(() => null)) as ApiErrorBody | null;
  throw new Error(body?.error.details?.[0]?.message ?? body?.error.message ?? "Couldn't load analytics.");
}

/**
 * Loads a report, again whenever the query changes. The last report stays while the next one
 * loads. Pass null to load nothing.
 */
export function useAnalytics(query: AnalyticsQuery | null) {
  const search = query
    ? new URLSearchParams(
        Object.entries({ ...query, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }).filter(
          (entry): entry is [string, string] => Boolean(entry[1]),
        ),
      ).toString()
    : null;
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: AnalyticsReport; error?: string } | null>(null);
  const key = search === null ? null : `${search}#${version}`;

  useEffect(() => {
    if (search === null || key === null) return;
    const controller = new AbortController();
    fetchAnalytics(search, controller.signal).then(
      (data) => setResult({ key, data }),
      (error: unknown) => {
        if (!controller.signal.aborted) setResult({ key, error: error instanceof Error ? error.message : "Couldn't load analytics." });
      },
    );
    return () => controller.abort();
  }, [search, key]);

  return {
    data: result?.data,
    error: result?.key === key ? result?.error : undefined,
    loading: key !== null && result?.key !== key,
    reload: useCallback(() => setVersion((current) => current + 1), []),
  };
}
