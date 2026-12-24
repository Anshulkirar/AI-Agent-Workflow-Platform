import { toast } from "@/lib/toast";
import { agentsApi, listConnectedTools, type AgentChanges } from "./api";
import { createRemoteList } from "./remote-list";
import type { Agent, AgentInput } from "./types";

const agents = createRemoteList<Agent>(async () => {
  // Agents used to be kept in the browser. Drop that copy.
  for (const key of Object.keys(window.localStorage)) {
    if (key.startsWith("agentflow-agents-v1")) window.localStorage.removeItem(key);
  }
  return agentsApi.list();
});

const tools = createRemoteList(listConnectedTools);

export const useConnectedTools = tools.useList;

/** The list with its loading and error state. */
export const useAgentList = agents.useList;
export const reloadAgents = agents.load;

export function useAgents() {
  return agents.useList().items;
}

export function useAgent(id: string) {
  return useAgents().find((agent) => agent.id === id);
}

const replace = (agent: Agent) => agents.change((items) => items.map((item) => (item.id === agent.id ? agent : item)));

/** Saves for one agent run one after another, so an older response never lands on a newer edit. */
const queues = new Map<string, Promise<unknown>>();
const latest = new Map<string, number>();

export const agentStore = {
  get(id: string) {
    return agents.read().find((agent) => agent.id === id);
  },

  async create(input: AgentInput): Promise<Agent> {
    const workspace = agents.workspace();
    const agent = await agentsApi.create(input);
    if (workspace === agents.workspace()) agents.change((items) => [agent, ...items]);
    return agent;
  },

  /** Shows the change at once; puts the old values back and throws if the server refuses it. */
  async update(id: string, changes: AgentChanges): Promise<void> {
    const workspace = agents.workspace();
    const before = this.get(id);
    agents.change((items) => items.map((item) => (item.id === id ? { ...item, ...changes } : item)));
    const sequence = (latest.get(id) ?? 0) + 1;
    latest.set(id, sequence);
    const save = (queues.get(id) ?? Promise.resolve()).catch(() => {}).then(() => agentsApi.update(id, changes));
    queues.set(id, save);
    try {
      const saved = await save;
      if (latest.get(id) === sequence) replace(saved);
    } catch (error) {
      if (before && workspace === agents.workspace()) {
        const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, before[key as keyof Agent]]));
        agents.change((items) => items.map((item) => (item.id === id ? { ...item, ...previous } : item)));
      }
      // The undo above can be stale if edits overlapped, so ask the server.
      void agents.load();
      throw error;
    }
  },

  /** Disappears at once; comes back and throws if the server refuses. Deleting cannot be undone. */
  async remove(id: string): Promise<void> {
    const workspace = agents.workspace();
    const list = agents.read();
    const index = list.findIndex((agent) => agent.id === id);
    const removed = list[index];
    agents.change((items) => items.filter((agent) => agent.id !== id));
    try {
      await agentsApi.remove(id);
    } catch (error) {
      if (removed && workspace === agents.workspace()) agents.change((items) => [...items.slice(0, index), removed, ...items.slice(index)]);
      void agents.load();
      throw error;
    }
  },

  async duplicate(id: string): Promise<Agent | null> {
    const source = this.get(id);
    if (!source) return null;
    const { description, icon, color, instructions, tools, knowledge, settings, workflow } = source;
    const copy = await agentsApi.create({
      name: `${source.name} (copy)`,
      status: "draft",
      description,
      icon,
      color,
      instructions,
      tools,
      knowledge,
      settings,
      ...(workflow ? { workflow } : {}),
    });
    agents.change((items) => [copy, ...items]);
    return copy;
  },

  /** Run counters belong to the server; this only fetches them again. */
  recordRun(_id: string, _success: boolean) {
    void agents.load();
  },
};

export function reportError(title: string, error: unknown) {
  toast({ tone: "error", title, description: error instanceof Error ? error.message : "Something went wrong." }, 8000);
}
