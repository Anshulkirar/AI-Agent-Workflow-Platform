import type { Pool } from "@agentflow/db";
import type { TenantContext, TenantScope } from "@agentflow/types";
import { definitionByKey, executableKeys, splitSecrets } from "./catalog.js";
import { decryptCredentials, encryptCredentials } from "./crypto.js";

export type ToolRow = {
  id: string;
  user_id: string;
  definition_key: string;
  name: string;
  description: string;
  enabled: boolean;
  status: "connected" | "needs_setup" | "error";
  config: unknown;
  credentials_encrypted: string | null;
  credential_fields: string[];
  input_schema: unknown;
  output_schema: unknown;
  last_tested_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
};

export function publicTool(row: ToolRow) {
  return {
    id: row.id,
    ownerId: row.user_id,
    definitionKey: row.definition_key,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    status: row.status,
    config: row.config,
    credentialsConfigured: Boolean(row.credentials_encrypted),
    credentialFields: row.credential_fields,
    executable: executableKeys.includes(row.definition_key),
    inputSchema: row.input_schema,
    outputSchema: row.output_schema,
    lastTestedAt: row.last_tested_at?.toISOString() ?? null,
    lastError: row.last_error,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export class ToolsRepository {
  constructor(
    private db: Pool,
    private encryptionKey: string,
  ) {}

  async create(
    tenant: TenantContext,
    input: {
      definitionKey: string;
      name: string;
      description: string;
      enabled: boolean;
      config: Record<string, unknown>;
      credentials?: Record<string, unknown>;
      inputSchema: Record<string, unknown>;
      outputSchema: Record<string, unknown>;
    },
  ) {
    if (!definitionByKey.has(input.definitionKey)) return null;
    const { config, secrets } = splitSecrets(input.definitionKey, input.config, input.credentials);
    const fields = Object.keys(secrets);
    const encrypted = fields.length ? encryptCredentials(secrets, this.encryptionKey) : null;
    const result = await this.db.query<ToolRow>(
      `INSERT INTO tool_integrations (user_id, definition_key, name, description, enabled, status, config, credentials_encrypted, credential_fields, input_schema, output_schema, organization_id, workspace_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [
        tenant.userId,
        input.definitionKey,
        input.name,
        input.description,
        input.enabled,
        "needs_setup",
        JSON.stringify(config),
        encrypted,
        fields,
        JSON.stringify(input.inputSchema),
        JSON.stringify(input.outputSchema),
        tenant.organizationId,
        tenant.workspaceId,
      ],
    );
    return publicTool(result.rows[0]!);
  }

  async list(scope: TenantScope) {
    const result = await this.db.query<ToolRow>(
      "SELECT * FROM tool_integrations WHERE organization_id = $1 AND workspace_id = $2 ORDER BY created_at DESC",
      [scope.organizationId, scope.workspaceId],
    );
    return result.rows.map(publicTool);
  }
  /** Enabled, runnable tools an agent has: those its version lists, plus those attached to it here. */
  async forAgent(scope: TenantScope, agentId: string, listed: string[]) {
    const result = await this.db.query<ToolRow>(
      `SELECT * FROM tool_integrations
       WHERE organization_id = $1 AND workspace_id = $2 AND enabled AND definition_key = ANY($5::text[])
         AND (id = ANY($3::uuid[]) OR id IN (SELECT tool_id FROM tool_agent_associations WHERE agent_id = $4))
       ORDER BY created_at, id`,
      [scope.organizationId, scope.workspaceId, listed, agentId, executableKeys],
    );
    return result.rows;
  }
  async find(scope: TenantScope, id: string) {
    const row = await this.row(scope, id);
    return row ? publicTool(row) : null;
  }
  /** The raw row, including the encrypted credentials — never send this to a client. */
  private async row(scope: TenantScope, id: string) {
    const result = await this.db.query<ToolRow>(
      "SELECT * FROM tool_integrations WHERE id = $1 AND organization_id = $2 AND workspace_id = $3",
      [id, scope.organizationId, scope.workspaceId],
    );
    return result.rows[0] ?? null;
  }
  async update(scope: TenantScope, id: string, input: Record<string, unknown>) {
    const row = await this.row(scope, id);
    if (!row) return null;
    // Only a change to settings or secrets touches them and invalidates the last connection test.
    const reconfigured = input.config !== undefined || input.credentials !== undefined;
    let settings = row.config;
    let encrypted = row.credentials_encrypted;
    let fields = row.credential_fields;
    if (reconfigured) {
      const { config, secrets, remove } = splitSecrets(
        row.definition_key,
        (input.config ?? row.config) as Record<string, unknown>,
        input.credentials as Record<string, unknown> | undefined,
      );
      // Secrets are write-only, so a caller cannot resend them: those not named are kept.
      const stored = encrypted ? decryptCredentials(encrypted, this.encryptionKey) : {};
      const merged = { ...stored, ...secrets };
      for (const key of remove) delete merged[key];
      settings = config;
      fields = Object.keys(merged);
      encrypted = fields.length ? encryptCredentials(merged, this.encryptionKey) : null;
    }
    const values = {
      name: (input.name as string | undefined) ?? row.name,
      description: (input.description as string | undefined) ?? row.description,
      enabled: (input.enabled as boolean | undefined) ?? row.enabled,
      inputSchema:
        (input.inputSchema as Record<string, unknown> | undefined) ??
        row.input_schema,
      outputSchema:
        (input.outputSchema as Record<string, unknown> | undefined) ??
        row.output_schema,
    };
    const result = await this.db.query<ToolRow>(
      `UPDATE tool_integrations SET name=$2,description=$3,enabled=$4,config=$5,input_schema=$6,output_schema=$7,credentials_encrypted=$8,credential_fields=$9,status=CASE WHEN $10 THEN 'needs_setup' ELSE status END,last_error=CASE WHEN $10 THEN NULL ELSE last_error END,updated_at=now() WHERE id=$1 RETURNING *`,
      [
        id,
        values.name,
        values.description,
        values.enabled,
        JSON.stringify(settings),
        JSON.stringify(values.inputSchema),
        JSON.stringify(values.outputSchema),
        encrypted,
        fields,
        reconfigured,
      ],
    );
    return result.rows[0] ? publicTool(result.rows[0]) : null;
  }
  async remove(scope: TenantScope, id: string) {
    return (
      (
        await this.db.query(
          "DELETE FROM tool_integrations WHERE id = $1 AND organization_id = $2 AND workspace_id = $3",
          [id, scope.organizationId, scope.workspaceId],
        )
      ).rowCount !== 0
    );
  }
  async setConnectionStatus(
    scope: TenantScope,
    id: string,
    status: "connected" | "needs_setup" | "error",
    error?: string,
  ) {
    const result = await this.db.query<ToolRow>(
      "UPDATE tool_integrations SET status=$4,last_error=$5,last_tested_at=now(),updated_at=now() WHERE id=$1 AND organization_id=$2 AND workspace_id=$3 RETURNING *",
      [
        id,
        scope.organizationId,
        scope.workspaceId,
        status,
        status === "error" ? (error ?? "Connection test failed") : null,
      ],
    );
    return result.rows[0] ? publicTool(result.rows[0]) : null;
  }
  async credentials(scope: TenantScope, id: string) {
    const row = await this.row(scope, id);
    if (!row?.credentials_encrypted) return null;
    return decryptCredentials(row.credentials_encrypted, this.encryptionKey);
  }
  async associate(
    tenant: TenantContext,
    toolId: string,
    agentId: string,
    config: Record<string, unknown>,
  ) {
    await this.db.query(
      `INSERT INTO tool_agent_associations (tool_id,agent_id,user_id,config)
       SELECT id,$2,$3,$4 FROM tool_integrations WHERE id=$1 AND organization_id=$5 AND workspace_id=$6
       ON CONFLICT (tool_id,agent_id) DO UPDATE SET config=EXCLUDED.config`,
      [toolId, agentId, tenant.userId, JSON.stringify(config), tenant.organizationId, tenant.workspaceId],
    );
  }
  async associations(scope: TenantScope, toolId: string) {
    const result = await this.db.query<{
      agent_id: string;
      config: unknown;
      created_at: Date;
    }>(
      `SELECT a.agent_id,a.config,a.created_at FROM tool_agent_associations a
       JOIN tool_integrations t ON t.id=a.tool_id
       WHERE t.id=$1 AND t.organization_id=$2 AND t.workspace_id=$3 ORDER BY a.created_at`,
      [toolId, scope.organizationId, scope.workspaceId],
    );
    return result.rows.map((row) => ({
      agentId: row.agent_id,
      config: row.config,
      createdAt: row.created_at.toISOString(),
    }));
  }
  async unassociate(scope: TenantScope, toolId: string, agentId: string) {
    return (
      (
        await this.db.query(
          `DELETE FROM tool_agent_associations a USING tool_integrations t
           WHERE t.id=a.tool_id AND a.tool_id=$1 AND a.agent_id=$2 AND t.organization_id=$3 AND t.workspace_id=$4`,
          [toolId, agentId, scope.organizationId, scope.workspaceId],
        )
      ).rowCount !== 0
    );
  }
}
