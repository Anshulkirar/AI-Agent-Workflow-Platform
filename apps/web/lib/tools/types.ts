import type { ToolField } from "@/lib/agents/catalog";

export type ConnectionStatus = "connected" | "needs_setup" | "error";

/** A field of a tool's connection form, as the tools service describes it. */
export type DefinitionField = Omit<ToolField, "type" | "defaultValue"> & {
  type: "text" | "textarea" | "password" | "number" | "select" | "switch";
  defaultValue?: string | number | boolean;
  required?: boolean;
  /** Write-only: stored encrypted, never sent back. */
  secret?: boolean;
};

/** A catalogue entry. */
export type ToolDefinition = {
  /** Stored definition key. */
  key: string;
  /** Catalogue slug, used for icons and URLs. */
  id: string;
  name: string;
  description: string;
  category: string;
  executable: boolean;
  fields: DefinitionField[];
};

/** A tool connected in this workspace. It never carries credentials, only the names of the stored ones. */
export type Tool = {
  id: string;
  definitionKey: string;
  name: string;
  description: string;
  enabled: boolean;
  status: ConnectionStatus;
  config: Record<string, unknown>;
  credentialFields: string[];
  credentialsConfigured: boolean;
  executable: boolean;
  inputSchema: Record<string, unknown>;
  lastTestedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ToolSettings = {
  name: string;
  description: string;
  config: Record<string, unknown>;
  credentials?: Record<string, string>;
  inputSchema?: Record<string, unknown>;
};
