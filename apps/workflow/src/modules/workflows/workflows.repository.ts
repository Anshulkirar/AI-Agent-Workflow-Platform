import { limitOf, lockQuota, planLimitMessage, type PlanEntitlements } from "@agentflow/tenancy";
import { AppError } from "../../errors.js";
import type { Pool } from "@agentflow/db";
import type { TenantContext, TenantScope, WorkflowDefinition } from "@agentflow/types";

type WorkflowRow = {
  id: string;
  user_id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  status: string;
  trigger: unknown;
  tags: string[];
  graph: unknown;
  settings: unknown;
  current_version: number;
  runs: number;
  success_rate: string | number;
  avg_duration_ms: number;
  last_run_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export function toWorkflow(row: WorkflowRow) {
  return {
    id: row.id,
    ownerId: row.user_id,
    name: row.name,
    description: row.description,
    icon: row.icon,
    color: row.color,
    status: row.status,
    trigger: row.trigger,
    tags: row.tags,
    graph: row.graph,
    settings: row.settings,
    version: row.current_version,
    runs: row.runs,
    successRate: Number(row.success_rate),
    avgDurationMs: row.avg_duration_ms,
    lastRunAt: row.last_run_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Every query is limited to one organization and workspace. `user_id` only records who did it. */
export class WorkflowsRepository {
  constructor(private db: Pool) {}

  async create(tenant: TenantContext, definition: WorkflowDefinition, plan: PlanEntitlements) {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const max = limitOf(plan, "workflows");
      if (max !== Infinity) {
        await lockQuota(client, `workflows:${tenant.workspaceId}`);
        const { rows } = await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM workflows WHERE workspace_id=$1",
          [tenant.workspaceId],
        );
        if (rows[0]!.count >= max) {
          throw new AppError(402, "PLAN_LIMIT_REACHED", planLimitMessage(plan, `${max} workflows per workspace`));
        }
      }
      const workflow = (
        await client.query<WorkflowRow>(
          `INSERT INTO workflows (user_id,name,description,icon,color,status,trigger,tags,organization_id,workspace_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [
            tenant.userId,
            definition.name,
            definition.description,
            definition.icon,
            definition.color,
            definition.status,
            JSON.stringify(definition.trigger),
            definition.tags,
            tenant.organizationId,
            tenant.workspaceId,
          ],
        )
      ).rows[0]!;
      await client.query(
        `INSERT INTO workflow_versions (workflow_id,user_id,version,graph,settings,changelog) VALUES ($1,$2,1,$3,$4,'Initial version')`,
        [
          workflow.id,
          tenant.userId,
          JSON.stringify(definition.graph),
          JSON.stringify(definition.settings),
        ],
      );
      await client.query("COMMIT");
      return toWorkflow({
        ...workflow,
        graph: definition.graph,
        settings: definition.settings,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async list(scope: TenantScope) {
    const result = await this.db.query<WorkflowRow>(
      "SELECT * FROM workflows WHERE organization_id=$1 AND workspace_id=$2 ORDER BY updated_at DESC",
      [scope.organizationId, scope.workspaceId],
    );
    return Promise.all(
      result.rows.map((row) => this.withCurrentDefinition(row)),
    );
  }
  async find(scope: TenantScope, id: string) {
    const result = await this.db.query<WorkflowRow>(
      "SELECT * FROM workflows WHERE id=$1 AND organization_id=$2 AND workspace_id=$3",
      [id, scope.organizationId, scope.workspaceId],
    );
    return result.rows[0] ? this.withCurrentDefinition(result.rows[0]) : null;
  }
  async update(
    tenant: TenantContext,
    id: string,
    definition: Partial<WorkflowDefinition>,
  ) {
    const editableColumns = [
      "name",
      "description",
      "icon",
      "color",
      "status",
      "trigger",
      "tags",
    ] as const;
    const editable = new Set<string>(editableColumns);
    const columns = Object.keys(definition).filter((key) => editable.has(key));
    if (
      !columns.length &&
      definition.graph === undefined &&
      definition.settings === undefined
    )
      return this.find(tenant, id);
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      // Proves the workflow is in this tenant (and locks it) before anything below writes by id alone.
      const owned = await client.query(
        "SELECT 1 FROM workflows WHERE id=$1 AND organization_id=$2 AND workspace_id=$3 FOR UPDATE",
        [id, tenant.organizationId, tenant.workspaceId],
      );
      if (!owned.rows.length) {
        await client.query("ROLLBACK");
        return null;
      }
      const values: unknown[] = [id];
      const assignments = columns.map((column, index) => {
        const value = (definition as Record<string, unknown>)[column];
        values.push(column === "trigger" ? JSON.stringify(value) : value);
        return `${column === "trigger" ? '"trigger"' : column}=$${index + 2}`;
      });
      if (assignments.length) {
        assignments.push(`updated_at=now()`);
        await client.query(
          `UPDATE workflows SET ${assignments.join(", ")} WHERE id=$1`,
          values,
        );
      }
      if (definition.graph !== undefined || definition.settings !== undefined) {
        const current = (
          await client.query<{
            graph: unknown;
            settings: unknown;
            version: number;
          }>(
            `SELECT current_version version, graph, settings FROM workflow_versions WHERE workflow_id=$1 ORDER BY version DESC LIMIT 1`,
            [id],
          )
        ).rows[0];
        const graph = definition.graph ?? current?.graph;
        const settings = definition.settings ?? current?.settings;
        const version = (current?.version ?? 0) + 1;
        await client.query(
          `INSERT INTO workflow_versions (workflow_id,user_id,version,graph,settings,changelog) VALUES ($1,$2,$3,$4,$5,'Updated workflow')`,
          [
            id,
            tenant.userId,
            version,
            JSON.stringify(graph),
            JSON.stringify(settings),
          ],
        );
        await client.query(
          "UPDATE workflows SET current_version=$1, updated_at=now() WHERE id=$2",
          [version, id],
        );
      } else
        await client.query("UPDATE workflows SET updated_at=now() WHERE id=$1", [id]);
      await client.query("COMMIT");
      return this.find(tenant, id);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async remove(scope: TenantScope, id: string) {
    return (
      (
        await this.db.query(
          "DELETE FROM workflows WHERE id=$1 AND organization_id=$2 AND workspace_id=$3 RETURNING id",
          [id, scope.organizationId, scope.workspaceId],
        )
      ).rowCount === 1
    );
  }

  async createVersion(
    tenant: TenantContext,
    id: string,
    graph: unknown,
    settings: unknown,
    changelog?: string,
  ) {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const current = (
        await client.query<{
          version: number;
          graph: unknown;
          settings: unknown;
        }>(
          `SELECT v.version,v.graph,v.settings FROM workflow_versions v JOIN workflows w ON w.id=v.workflow_id WHERE w.id=$1 AND w.organization_id=$2 AND w.workspace_id=$3 ORDER BY v.version DESC LIMIT 1`,
          [id, tenant.organizationId, tenant.workspaceId],
        )
      ).rows[0];
      if (!current) {
        await client.query("ROLLBACK");
        return null;
      }
      const version = current.version + 1;
      await client.query(
        `INSERT INTO workflow_versions (workflow_id,user_id,version,graph,settings,changelog) VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          id,
          tenant.userId,
          version,
          JSON.stringify(graph),
          JSON.stringify(settings ?? current.settings),
          changelog ?? null,
        ],
      );
      await client.query(
        `UPDATE workflows SET current_version=$1, updated_at=now() WHERE id=$2`,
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
    const result = await this.db.query(
      `SELECT v.id,v.workflow_id,v.version,v.graph,v.settings,v.changelog,v.created_at,w.current_version FROM workflow_versions v JOIN workflows w ON w.id=v.workflow_id WHERE w.id=$1 AND w.organization_id=$2 AND w.workspace_id=$3 ORDER BY v.version DESC`,
      [id, scope.organizationId, scope.workspaceId],
    );
    return result.rows;
  }
  async version(scope: TenantScope, id: string, version: number) {
    const result = await this.db.query(
      `SELECT v.id,v.workflow_id,v.version,v.graph,v.settings,v.changelog,v.created_at,w.current_version FROM workflow_versions v JOIN workflows w ON w.id=v.workflow_id WHERE w.id=$1 AND w.organization_id=$2 AND w.workspace_id=$3 AND v.version=$4`,
      [id, scope.organizationId, scope.workspaceId, version],
    );
    return result.rows[0] ?? null;
  }
  async activateVersion(scope: TenantScope, id: string, version: number) {
    const result = await this.db.query(
      `UPDATE workflows w SET current_version=$4,updated_at=now() FROM workflow_versions v WHERE w.id=$1 AND w.organization_id=$2 AND w.workspace_id=$3 AND v.workflow_id=w.id AND v.version=$4 RETURNING w.id`,
      [id, scope.organizationId, scope.workspaceId, version],
    );
    return result.rowCount === 1;
  }
  private async withCurrentDefinition(row: WorkflowRow) {
    const result = await this.db.query<{ graph: unknown; settings: unknown }>(
      "SELECT graph,settings FROM workflow_versions WHERE workflow_id=$1 AND version=$2",
      [row.id, row.current_version],
    );
    return toWorkflow({
      ...row,
      graph: result.rows[0]?.graph ?? row.graph,
      settings: result.rows[0]?.settings ?? row.settings,
    });
  }
}
