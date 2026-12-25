"use client";

// Real OAuth connections, held by the tools service. Other integrations are still simulated (store.ts).
import { useCallback, useEffect, useState } from "react";
import type { ApiErrorBody, OAuthIntegration } from "@agentflow/types";
import { tenantHeaders } from "@/lib/organizations/tenant";
import { integrationsById } from "./catalog";
import type { IntegrationConnection } from "./types";

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/v1/tools/integrations${path}`, {
    method,
    cache: "no-store",
    headers: { ...tenantHeaders(), ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T;
  const payload = (await response.json().catch(() => null)) as ApiErrorBody | null;
  throw new Error(payload?.error.details?.[0]?.message ?? payload?.error.message ?? "Something went wrong.");
}

export const oauthApi = {
  list: () => request<OAuthIntegration[]>("GET", ""),
  authorize: (id: string, scopes: string[]) => request<{ url: string }>("POST", `/${id}/authorize`, { scopes }),
  complete: (state: string, code: string) =>
    request<{ integrationId: string; accountName: string }>("POST", "/callback", { state, code }),
  test: (id: string) => request<{ ok: boolean; error: string | null }>("POST", `/${id}/test`),
  disconnect: (id: string) => request<void>("DELETE", `/${id}`),
};

/** A server connection in the shape the page's cards and counters already understand. */
function toConnection({ id, connection }: OAuthIntegration): IntegrationConnection | null {
  const definition = integrationsById.get(id);
  if (!connection || !definition) return null;
  return {
    id,
    status: connection.status,
    config: definition.accountKey ? { [definition.accountKey]: connection.accountName } : {},
    scopes: connection.scopes,
    alerts: true,
    error: connection.error ?? undefined,
    connectedAt: connection.connectedAt,
    updatedAt: connection.lastTestedAt ?? connection.connectedAt,
    lastTestedAt: connection.lastTestedAt,
    lastSyncAt: null,
    requests7d: 0,
    avgLatencyMs: 0,
    events: [],
  };
}

export function useOAuthIntegrations() {
  const [integrations, setIntegrations] = useState<OAuthIntegration[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(
    () =>
      oauthApi.list().then(
        (next) => {
          setIntegrations(next);
          setError(null);
        },
        (failure: Error) => setError(failure.message),
      ),
    [],
  );
  useEffect(() => {
    void reload();
  }, [reload]);

  const connections = (integrations ?? []).flatMap((item) => toConnection(item) ?? []);
  return { integrations, connections, error, reload };
}
