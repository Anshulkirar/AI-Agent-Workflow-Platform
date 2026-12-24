import { tenantHeaders } from "@/lib/organizations/tenant";
import type { WorkflowRecord, WorkflowInput } from "./types";
import type { ModelSettings, Workflow } from "@/lib/agents/types";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/v1/workflows${path}`, {
    credentials: "include",
    ...init,
    headers: { "content-type": "application/json", ...tenantHeaders(), ...init?.headers },
  });
  if (!response.ok) throw new Error(`Workflow request failed (${response.status})`);
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export const workflowsApi = {
  list: () => request<WorkflowRecord[]>( ""),
  get: (id: string) => request<WorkflowRecord>(`/${id}`),
  create: (input: WorkflowInput & { graph: Workflow; settings: ModelSettings }) =>
    request<WorkflowRecord>("", { method: "POST", body: JSON.stringify(input) }),
  update: (id: string, patch: Record<string, unknown>) =>
    request<WorkflowRecord>(`/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  remove: (id: string) => request<void>(`/${id}`, { method: "DELETE" }),
};
