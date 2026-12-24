import { tenantHeaders } from "@/lib/organizations/tenant";
import type { Tool, ToolDefinition, ToolSettings } from "./types";

type ErrorBody = { error?: { message?: string; details?: { field: string; message: string }[] } };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/v1/tools${path}`, {
      credentials: "include",
      cache: "no-store",
      ...init,
      headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...tenantHeaders() },
    });
  } catch {
    throw new Error("Could not reach the server. Check your connection.");
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ErrorBody | null;
    const details = body?.error?.details?.map((item) => `${item.field}: ${item.message}`).join(" ");
    throw new Error([body?.error?.message ?? `Request failed (${response.status}).`, details].filter(Boolean).join(" "));
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export const toolsApi = {
  definitions: () => request<ToolDefinition[]>("/definitions"),
  list: () => request<Tool[]>(""),
  create: (tool: ToolSettings & { definitionKey: string }) => request<Tool>("", { method: "POST", body: JSON.stringify(tool) }),
  update: (id: string, changes: Partial<ToolSettings> & { enabled?: boolean }) =>
    request<Tool>(`/${id}`, { method: "PATCH", body: JSON.stringify(changes) }),
  remove: (id: string) => request<void>(`/${id}`, { method: "DELETE" }),
  test: (id: string) => request<Tool>(`/${id}/test`, { method: "POST", body: JSON.stringify({ status: "connected" }) }),
};
