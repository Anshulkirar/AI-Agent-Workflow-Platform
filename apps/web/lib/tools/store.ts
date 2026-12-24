import { createRemoteList } from "@/lib/agents/remote-list";
import { toolsApi } from "./api";
import { catalogId } from "./catalog";
import type { Tool, ToolDefinition, ToolSettings } from "./types";

// Earlier versions kept demo tools, credentials included, in the browser.
if (typeof window !== "undefined") {
  try {
    Object.keys(window.localStorage)
      .filter((key) => key.startsWith("agentflow-tools-v1"))
      .forEach((key) => window.localStorage.removeItem(key));
  } catch {}
}

const tools = createRemoteList(toolsApi.list);
const definitions = createRemoteList<ToolDefinition>(toolsApi.definitions);

export const useToolList = tools.useList;
export const reloadTools = tools.load;
export const useDefinitionList = definitions.useList;
export const reloadDefinitions = definitions.load;

/** Which catalogue entries are connected, for screens that only need that. */
export function useToolInstalls() {
  return tools.useList().items.map((tool) => ({ id: catalogId(tool.definitionKey), enabled: tool.enabled, status: tool.status }));
}

const put = (tool: Tool) =>
  tools.change((items) => (items.some((item) => item.id === tool.id) ? items.map((item) => (item.id === tool.id ? tool : item)) : [tool, ...items]));

/** Every change is applied only once the server has accepted it. */
export const toolStore = {
  async create(input: ToolSettings & { definitionKey: string }) {
    const tool = await toolsApi.create(input);
    put(tool);
    return tool;
  },
  async update(id: string, changes: Partial<ToolSettings> & { enabled?: boolean }) {
    const tool = await toolsApi.update(id, changes);
    put(tool);
    return tool;
  },
  /** Runs the connection test on the server and returns the tool with its new status. */
  async test(id: string) {
    const tool = await toolsApi.test(id);
    put(tool);
    return tool;
  },
  async remove(id: string) {
    await toolsApi.remove(id);
    tools.change((items) => items.filter((item) => item.id !== id));
  },
};
