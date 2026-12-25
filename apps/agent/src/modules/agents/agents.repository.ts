import { limitOf, lockQuota, planLimitMessage, type PlanEntitlements } from "@agentflow/tenancy";
import { AppError } from "../../errors.js";
import { withTransaction, type Pool } from "@agentflow/db";
import type { AgentDefinition, TenantContext, TenantScope } from "@agentflow/types";
import { recordAudit } from "../audit/audit.js";

const CONFIG_FIELDS = ["instructions", "tools", "knowledge", "settings", "workflow"] as const;

// jsonb reorders keys, so values are compared without regard to key order.
const stable = (value: unknown): string =>
  Array.isArray(value) ? `[${value.map(stable).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${key}:${stable(item)}`).join(",")}}`
      : JSON.stringify(value ?? null);

/** Numbered after the highest version, not the current one: an older version may have been activated. */
const NEXT_VERSION = "SELECT COALESCE(max(version), 0) + 1 AS next FROM agent_versions WHERE agent_id = $1";

type AgentRow = {
  id: string;
  user_id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  status: string;
  instructions: string;
  tools: string[];
  knowledge: string[];
  settings: unknown;
  workflow: unknown | null;
  current_version: number;
  runs: number;
  success_rate: string | number;
  last_run_at: Date | null;
  created_at: Date;
  updated_at: Date;
};
export function toAgent(row: AgentRow) {
  return {
    id: row.id,
    ownerId: row.user_id,
    name: row.name,
    description: row.description,
    icon: row.icon,
    color: row.color,
    status: row.status,
    instructions: row.instructions,
    tools: row.tools,
    knowledge: row.knowledge,
    settings: row.settings,
    workflow: row.workflow,
    version: row.current_version,
    runs: row.runs,
    successRate: Number(row.success_rate),
    lastRunAt: row.last_run_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
/** Every query is limited to one organization and workspace. `user_id` only records who did it. */
export class AgentsRepository {
  constructor(private db: Pool) {}
  async create(tenant: TenantContext, agent: AgentDefinition, plan: PlanEntitlements) {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const max = limitOf(plan, "agents");
      if (max !== Infinity) {
        await lockQuota(client, `agents:${tenant.workspaceId}`);
        const { rows } = await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM agents WHERE workspace_id=$1",
          [tenant.workspaceId],
        );
        if (rows[0]!.count >= max) {
          throw new AppError(402, "PLAN_LIMIT_REACHED", planLimitMessage(plan, `${max} agents per workspace`));
        }
      }
      const row = (
        await client.query<AgentRow>(
          `INSERT INTO agents (user_id,name,description,icon,color,status,organization_id,workspace_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [
            tenant.userId,
            agent.name,
            agent.description,
            agent.icon,
            agent.color,
            agent.status,
            tenant.organizationId,
            tenant.workspaceId,
          ],
        )
      ).rows[0]!;
      await client.query(
        `INSERT INTO agent_versions (agent_id,user_id,version,instructions,tools,knowledge,settings,workflow,changelog) VALUES ($1,$2,1,$3,$4,$5,$6,$7,'Initial version')`,
        [
          row.id,
          tenant.userId,
          agent.instructions,
          agent.tools,
          agent.knowledge,
          JSON.stringify(agent.settings),
          agent.workflow === undefined ? null : JSON.stringify(agent.workflow),
        ],
      );
      await client.query("COMMIT");
      return toAgent({
        ...row,
        instructions: agent.instructions,
        tools: agent.tools,
        knowledge: agent.knowledge,
        settings: agent.settings,
        workflow: agent.workflow ?? null,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async list(scope: TenantScope) {
    const result = await this.db.query<AgentRow>(
      "SELECT * FROM agents WHERE organization_id=$1 AND workspace_id=$2 ORDER BY updated_at DESC",
      [scope.organizationId, scope.workspaceId],
    );
    return Promise.all(
      result.rows.map((row) => this.withCurrentDefinition(row)),
    );
  }
  async find(scope: TenantScope, id: string) {
    const result = await this.db.query<AgentRow>(
      "SELECT * FROM agents WHERE id=$1 AND organization_id=$2 AND workspace_id=$3",
      [id, scope.organizationId, scope.workspaceId],
    );
    return result.rows[0] ? this.withCurrentDefinition(result.rows[0]) : null;
  }
  async update(tenant: TenantContext, id: string, patch: Partial<AgentDefinition>) {
    const metadata = [
      "name",
      "description",
      "icon",
      "color",
      "status",
    ] as const;
    const columns = Object.keys(patch).filter(
      (key) =>
        metadata.includes(key as (typeof metadata)[number]) ||
        key === "instructions" ||
        key === "tools" ||
        key === "knowledge" ||
        key === "settings" ||
        key === "workflow",
    );
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      // Proves the agent is in this tenant (and locks it) before anything below writes by id alone.
      const owned = await client.query(
        "SELECT 1 FROM agents WHERE id=$1 AND organization_id=$2 AND workspace_id=$3 FOR UPDATE",
        [id, tenant.organizationId, tenant.workspaceId],
      );
      if (!owned.rows.length) {
        await client.query("ROLLBACK");
        return null;
      }
      const metaColumns = columns.filter((key) =>
        metadata.includes(key as (typeof metadata)[number]),
      );
      if (metaColumns.length) {
        const values: unknown[] = [id];
        const assignments = metaColumns.map((column, index) => {
          values.push((patch as Record<string, unknown>)[column]!);
          return `${column}=$${index + 2}`;
        });
        await client.query(
          `UPDATE agents SET ${assignments.join(",")},updated_at=now() WHERE id=$1`,
          values,
        );
      }
      const configChanged = columns.some((key) =>
        ["instructions", "tools", "knowledge", "settings", "workflow"].includes(
          key,
        ),
      );
      if (configChanged) {
        const current = (
          await client.query<{
            instructions: string;
            tools: string[];
            knowledge: string[];
            settings: unknown;
            workflow: unknown | null;
            version: number;
          }>(
            "SELECT v.version,v.instructions,v.tools,v.knowledge,v.settings,v.workflow FROM agent_versions v JOIN agents a ON a.id=v.agent_id WHERE v.agent_id=$1 AND v.version=a.current_version",
            [id],
          )
        ).rows[0];
        if (!current) throw new Error("Agent has no current version");
        const instructions = patch.instructions ?? current.instructions,
          tools = patch.tools ?? current.tools,
          knowledge = patch.knowledge ?? current.knowledge,
          settings = patch.settings ?? current.settings,
          workflow = patch.workflow ?? current.workflow;
        const next = { instructions, tools, knowledge, settings, workflow };
        const changed = CONFIG_FIELDS.filter((field) => stable(next[field]) !== stable(current[field]));
        const version = (await client.query<{ next: number }>(NEXT_VERSION, [id])).rows[0]!.next;
        const changelog = changed.length ? `Updated ${changed.join(", ")}` : "Saved without changes";
        await recordAudit(client, tenant, id, "version.created", { version, changed });
        await client.query(
          `INSERT INTO agent_versions (agent_id,user_id,version,instructions,tools,knowledge,settings,workflow,changelog) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            id,
            tenant.userId,
            version,
            instructions,
            tools,
            knowledge,
            JSON.stringify(settings),
            workflow === undefined || workflow === null
              ? null
              : JSON.stringify(workflow),
            changelog,
          ],
        );
        await client.query(
          "UPDATE agents SET current_version=$1,updated_at=now() WHERE id=$2",
          [version, id],
        );
      } else
        await client.query("UPDATE agents SET updated_at=now() WHERE id=$1", [id]);
      await client.query("COMMIT");
      return this.find(tenant, id);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async remove(tenant: TenantContext, id: string) {
    return withTransaction(this.db, async (tx) => {
      const { rows } = await tx.query<{ name: string }>(
        "DELETE FROM agents WHERE id=$1 AND organization_id=$2 AND workspace_id=$3 RETURNING name",
        [id, tenant.organizationId, tenant.workspaceId],
      );
      if (rows[0]) await recordAudit(tx, tenant, id, "agent.deleted", { name: rows[0].name });
      return Boolean(rows[0]);
    });
  }
  /**
   * Makes a new version with an earlier one's configuration; no history is changed. Refused when
   * the agent has moved on from the version the person was looking at.
   */
  async rollback(tenant: TenantContext, id: string, target: number, expectedCurrent: number, reason?: string) {
    return withTransaction(this.db, async (tx) => {
      const agent = (await tx.query<{ current_version: number }>(
        "SELECT current_version FROM agents WHERE id=$1 AND organization_id=$2 AND workspace_id=$3 FOR UPDATE",
        [id, tenant.organizationId, tenant.workspaceId],
      )).rows[0];
      if (!agent) return { error: "missing" as const };
      if (agent.current_version !== expectedCurrent) return { error: "stale" as const, current: agent.current_version };
      if (target === agent.current_version) return { error: "current" as const };
      const version = (await tx.query<{ next: number }>(NEXT_VERSION, [id])).rows[0]!.next;
      const copied = await tx.query(
        `INSERT INTO agent_versions (agent_id,user_id,version,instructions,tools,knowledge,settings,workflow,changelog)
         SELECT agent_id,$3,$4,instructions,tools,knowledge,settings,workflow,$5 FROM agent_versions WHERE agent_id=$1 AND version=$2`,
        [id, target, tenant.userId, version, `Rolled back to version ${target}${reason ? `: ${reason}` : ""}`],
      );
      if (!copied.rowCount) return { error: "missing" as const };
      await tx.query("UPDATE agents SET current_version=$1,updated_at=now() WHERE id=$2", [version, id]);
      await recordAudit(tx, tenant, id, "version.rolled_back", { from: agent.current_version, to: target, version, ...(reason && { reason }) });
      return { version };
    });
  }
  async createVersion(
    tenant: TenantContext,
    id: string,
    configuration: {
      instructions: string;
      tools: string[];
      knowledge: string[];
      settings: unknown;
      workflow?: unknown;
    },
    changelog?: string,
  ) {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM agents WHERE id=$1 AND organization_id=$2 AND workspace_id=$3 FOR UPDATE", [id, tenant.organizationId, tenant.workspaceId]);
      const current = (
        await client.query<{ version: number }>(
          "SELECT v.version FROM agent_versions v JOIN agents a ON a.id=v.agent_id WHERE a.id=$1 AND a.organization_id=$2 AND a.workspace_id=$3 AND v.version=a.current_version",
          [id, tenant.organizationId, tenant.workspaceId],
        )
      ).rows[0];
      if (!current) {
        await client.query("ROLLBACK");
        return null;
      }
      const version = (await client.query<{ next: number }>(NEXT_VERSION, [id])).rows[0]!.next;
      await recordAudit(client, tenant, id, "version.created", { version });
      await client.query(
        `INSERT INTO agent_versions (agent_id,user_id,version,instructions,tools,knowledge,settings,workflow,changelog) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          tenant.userId,
          version,
          configuration.instructions,
          configuration.tools,
          configuration.knowledge,
          JSON.stringify(configuration.settings),
          configuration.workflow === undefined
            ? null
            : JSON.stringify(configuration.workflow),
          changelog ?? null,
        ],
      );
      await client.query(
        "UPDATE agents SET current_version=$1,updated_at=now() WHERE id=$2",
        [version, id],
      );
      await client.query("COMMIT");
      return version;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async versions(scope: TenantScope, id: string) {
    return (
      await this.db.query(
        `SELECT v.id,v.agent_id,v.version,v.instructions,v.tools,v.knowledge,v.settings,v.workflow,v.changelog,v.created_at,v.user_id,a.current_version FROM agent_versions v JOIN agents a ON a.id=v.agent_id WHERE a.id=$1 AND a.organization_id=$2 AND a.workspace_id=$3 ORDER BY v.version DESC`,
        [id, scope.organizationId, scope.workspaceId],
      )
    ).rows;
  }
  async version(scope: TenantScope, id: string, version: number) {
    return (
      (
        await this.db.query(
          `SELECT v.id,v.agent_id,v.version,v.instructions,v.tools,v.knowledge,v.settings,v.workflow,v.changelog,v.created_at,v.user_id,a.current_version FROM agent_versions v JOIN agents a ON a.id=v.agent_id WHERE a.id=$1 AND a.organization_id=$2 AND a.workspace_id=$3 AND v.version=$4`,
          [id, scope.organizationId, scope.workspaceId, version],
        )
      ).rows[0] ?? null
    );
  }
  async activateVersion(tenant: TenantContext, id: string, version: number) {
    return withTransaction(this.db, async (tx) => {
      const activated = (
        await tx.query(
          `UPDATE agents a SET current_version=$4,updated_at=now() FROM agent_versions v WHERE a.id=$1 AND a.organization_id=$2 AND a.workspace_id=$3 AND v.agent_id=a.id AND v.version=$4 RETURNING a.id`,
          [id, tenant.organizationId, tenant.workspaceId, version],
        )
      ).rowCount === 1;
      if (activated) await recordAudit(tx, tenant, id, "version.activated", { version });
      return activated;
    });
  }
  private async withCurrentDefinition(row: AgentRow) {
    const result = await this.db.query<{
      instructions: string;
      tools: string[];
      knowledge: string[];
      settings: unknown;
      workflow: unknown | null;
    }>(
      "SELECT instructions,tools,knowledge,settings,workflow FROM agent_versions WHERE agent_id=$1 AND version=$2",
      [row.id, row.current_version],
    );
    const current = result.rows[0];
    return toAgent({
      ...row,
      instructions: current?.instructions ?? row.instructions,
      tools: current?.tools ?? row.tools,
      knowledge: current?.knowledge ?? row.knowledge,
      settings: current?.settings ?? row.settings,
      workflow: current?.workflow ?? row.workflow,
    });
  }
}
