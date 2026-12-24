import { toolsById, type IconComponent, type ToolField } from "@/lib/agents/catalog";
import type { ConnectionStatus, ToolDefinition } from "./types";

/*
 * Presentation only. The catalogue itself (what exists, its fields, what can run) comes from the
 * tools service; icons and colors are matched to it by catalogue id.
 */

/** A settings field of the integrations screen. */
export type ConnectionField = ToolField & {
  required?: boolean;
  validate?: "url" | "email" | "port" | "json" | "hostname";
};

const ids: Record<string, string> = { web_search: "web-search", http: "api-request", postgres: "database-query", custom: "custom-tool" };
export const catalogId = (definitionKey: string) => ids[definitionKey] ?? definitionKey;

export function toolVisual(definitionKey: string): { icon: IconComponent; tone: string } {
  const tool = toolsById.get(catalogId(definitionKey)) ?? toolsById.get("custom-tool")!;
  return { icon: tool.icon, tone: tool.tone };
}

export const statusMeta = {
  connected: { label: "Connected", badge: "bg-success-soft text-success", dot: "bg-success" },
  needs_setup: { label: "Needs setup", badge: "bg-amber-500/10 text-amber-700 dark:text-amber-400", dot: "bg-amber-500" },
  error: { label: "Error", badge: "bg-danger-soft text-danger", dot: "bg-danger" },
} as const satisfies Record<ConnectionStatus, unknown>;

export const categoriesOf = (definitions: ToolDefinition[]) => ["All", ...new Set(definitions.map((item) => item.category))];
