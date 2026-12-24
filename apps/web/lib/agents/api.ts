import { tenantHeaders } from "@/lib/organizations/tenant";
import { defaultSettings } from "./catalog";
import type { Agent, AgentInput, Workflow } from "./types";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      credentials: "include",
      ...init,
      // Only with a body: the server rejects an empty body declared as JSON (as on DELETE).
      headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...tenantHeaders(), ...init?.headers },
    });
  } catch {
    throw new Error("Could not reach the server. Check your connection.");
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `Request failed (${response.status}).`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

type ServerAgent = Omit<Agent, "settings" | "workflow"> & {
  settings: Partial<Agent["settings"]> | null;
  workflow: Workflow | null;
};

function toAgent({ settings, workflow, ...agent }: ServerAgent): Agent {
  return { ...agent, settings: { ...defaultSettings, ...settings }, ...(workflow ? { workflow } : {}) };
}

export type AgentChanges = Partial<AgentInput> & { workflow?: Workflow };

export const agentsApi = {
  list: async () => (await request<ServerAgent[]>("/agents")).map(toAgent),
  get: async (id: string) => toAgent(await request<ServerAgent>(`/agents/${id}`)),
  create: async (agent: AgentInput & { workflow?: Workflow }) =>
    toAgent(await request<ServerAgent>("/agents", { method: "POST", body: JSON.stringify(agent) })),
  update: async (id: string, changes: AgentChanges) =>
    toAgent(await request<ServerAgent>(`/agents/${id}`, { method: "PATCH", body: JSON.stringify(changes) })),
  remove: (id: string) => request<void>(`/agents/${id}`, { method: "DELETE" }),
};

/** A tool connected in this workspace. Agents reference it by id. */
export type ConnectedTool = {
  id: string;
  name: string;
  description: string;
  definitionKey: string;
  /** False for tools that can be saved but not run yet; agents are never offered those. */
  executable: boolean;
  enabled: boolean;
  status: "connected" | "needs_setup" | "error";
};

export const listConnectedTools = () => request<ConnectedTool[]>("/tools");
