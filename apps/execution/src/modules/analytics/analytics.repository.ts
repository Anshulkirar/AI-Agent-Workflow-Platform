import type { Queryable } from "@agentflow/db";
import type { AnalyticsReport, RunTotals } from "@agentflow/types";

export type RunFilter = {
  organizationId: string;
  /** Null: every workspace in the organization. */
  workspaceId: string | null;
  from: string;
  to: string;
  timezone: string;
  sourceType?: "agent" | "workflow" | undefined;
  sourceId?: string | undefined;
  model?: string | undefined;
};

/**
 * The runs a report covers. The date bounds are turned into instants before comparing, so the
 * (organization, workspace, created_at) indexes can be used. Every value is a bound parameter.
 */
function where(filter: RunFilter) {
  const values: unknown[] = [filter.organizationId, filter.from, filter.to, filter.timezone];
  const clauses = [
    "r.organization_id = $1",
    "r.created_at >= ($2::date::timestamp AT TIME ZONE $4::text)",
    "r.created_at < (($3::date + 1)::timestamp AT TIME ZONE $4::text)",
  ];
  const add = (value: unknown, clause: (position: string) => string) => {
    values.push(value);
    clauses.push(clause(`$${values.length}`));
  };
  if (filter.workspaceId) add(filter.workspaceId, (p) => `r.workspace_id = ${p}`);
  if (filter.sourceType) add(filter.sourceType, (p) => `r.source_type = ${p}`);
  if (filter.sourceId) add(filter.sourceId, (p) => `r.source_id = ${p}`);
  if (filter.model) add(filter.model, (p) => `EXISTS (SELECT 1 FROM llm_usage m WHERE m.run_id = r.id AND m.model = ${p})`);
  return { sql: clauses.join(" AND "), values };
}

const TIMED = "r.status IN ('completed', 'failed') AND r.started_at IS NOT NULL";
const TOTALS = `
  count(*) AS total,
  count(*) FILTER (WHERE r.status = 'completed') AS completed,
  count(*) FILTER (WHERE r.status = 'failed') AS failed,
  count(*) FILTER (WHERE r.status = 'cancelled') AS cancelled,
  count(*) FILTER (WHERE r.status IN ('queued', 'running', 'waiting', 'waiting_approval')) AS active,
  avg(r.duration_ms) FILTER (WHERE ${TIMED}) AS avg_duration,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE ${TIMED}) AS p95_duration,
  COALESCE(sum(r.prompt_tokens), 0) AS input_tokens,
  COALESCE(sum(r.completion_tokens), 0) AS output_tokens`;

// pg returns bigint and numeric as strings.
type TotalsRow = Record<
  "total" | "completed" | "failed" | "cancelled" | "active" | "input_tokens" | "output_tokens",
  string
> & { avg_duration: string | null; p95_duration: number | null };

export function toTotals(row?: TotalsRow): RunTotals {
  const completed = Number(row?.completed ?? 0);
  const failed = Number(row?.failed ?? 0);
  const rounded = (value: string | number | null | undefined) => (value == null ? null : Math.round(Number(value)));
  return {
    total: Number(row?.total ?? 0),
    completed,
    failed,
    cancelled: Number(row?.cancelled ?? 0),
    active: Number(row?.active ?? 0),
    successRate: completed + failed ? (completed / (completed + failed)) * 100 : null,
    avgDurationMs: rounded(row?.avg_duration),
    p95DurationMs: rounded(row?.p95_duration),
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
  };
}

export async function totals(db: Queryable, filter: RunFilter): Promise<RunTotals> {
  const { sql, values } = where(filter);
  const { rows } = await db.query<TotalsRow>(`SELECT ${TOTALS} FROM execution_runs r WHERE ${sql}`, values);
  return toTotals(rows[0]);
}

/** Only days that have runs; the caller fills the gaps. */
export async function daily(db: Queryable, filter: RunFilter): Promise<Map<string, RunTotals>> {
  const { sql, values } = where(filter);
  const { rows } = await db.query<TotalsRow & { date: string }>(
    `SELECT to_char(r.created_at AT TIME ZONE $4::text, 'YYYY-MM-DD') AS date, ${TOTALS}
     FROM execution_runs r WHERE ${sql} GROUP BY 1`,
    values,
  );
  return new Map(rows.map((row) => [row.date, toTotals(row)]));
}

/** The busiest agents and workflows, named as they were called in their latest run. */
export async function bySource(db: Queryable, filter: RunFilter): Promise<AnalyticsReport["sources"]> {
  const { sql, values } = where(filter);
  const { rows } = await db.query<TotalsRow & { id: string; type: "agent" | "workflow"; name: string }>(
    `SELECT r.source_id AS id, r.source_type AS type,
            (array_agg(r.source_name ORDER BY r.created_at DESC))[1] AS name, ${TOTALS}
     FROM execution_runs r WHERE ${sql}
     GROUP BY r.source_id, r.source_type ORDER BY count(*) DESC, r.source_id LIMIT 200`,
    values,
  );
  return rows.map((row) => ({ id: row.id, type: row.type, name: row.name, ...toTotals(row) }));
}

export async function byModel(db: Queryable, filter: RunFilter): Promise<AnalyticsReport["models"]> {
  const { sql, values } = where(filter);
  // With a model filter, count only that model's calls, not the run's other models.
  const only = filter.model ? ` AND u.model = $${values.length}` : "";
  const { rows } = await db.query<Record<"provider" | "model" | "calls" | "runs" | "input_tokens" | "output_tokens", string>>(
    `SELECT u.provider, u.model, count(*) AS calls, count(DISTINCT u.run_id) AS runs,
            sum(u.input_tokens) AS input_tokens, sum(u.output_tokens) AS output_tokens
     FROM execution_runs r JOIN llm_usage u ON u.run_id = r.id
     WHERE ${sql}${only}
     GROUP BY u.provider, u.model ORDER BY sum(u.input_tokens + u.output_tokens) DESC`,
    values,
  );
  return rows.map((row) => ({
    provider: row.provider,
    model: row.model,
    calls: Number(row.calls),
    runs: Number(row.runs),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
  }));
}

export async function failures(db: Queryable, filter: RunFilter) {
  const { sql, values } = where(filter);
  const [codes, recent] = await Promise.all([
    db.query<{ code: string; count: string }>(
      `SELECT COALESCE(r.error_code, 'UNKNOWN') AS code, count(*) AS count
       FROM execution_runs r WHERE ${sql} AND r.status = 'failed' GROUP BY 1 ORDER BY count(*) DESC LIMIT 10`,
      values,
    ),
    db.query<{ id: string; source_name: string; error_code: string | null; error_message: string | null; created_at: Date }>(
      `SELECT r.id, r.source_name, r.error_code, left(r.error_message, 300) AS error_message, r.created_at
       FROM execution_runs r WHERE ${sql} AND r.status = 'failed' ORDER BY r.created_at DESC LIMIT 5`,
      values,
    ),
  ]);
  return {
    failures: codes.rows.map((row) => ({ code: row.code, count: Number(row.count) })),
    recentFailures: recent.rows.map((row) => ({
      id: row.id,
      sourceName: row.source_name,
      code: row.error_code,
      message: row.error_message,
      createdAt: row.created_at.toISOString(),
    })),
  };
}

/** Filter choices: everything that ran in the period, ignoring the source and model filters. */
export async function options(db: Queryable, filter: RunFilter): Promise<AnalyticsReport["options"]> {
  const { sql, values } = where({ ...filter, sourceType: undefined, sourceId: undefined, model: undefined });
  const [sources, models] = await Promise.all([
    db.query<{ id: string; type: "agent" | "workflow"; name: string }>(
      `SELECT DISTINCT ON (r.source_id) r.source_id AS id, r.source_type AS type, r.source_name AS name
       FROM execution_runs r WHERE ${sql} ORDER BY r.source_id, r.created_at DESC`,
      values,
    ),
    db.query<{ model: string }>(
      `SELECT DISTINCT u.model FROM execution_runs r JOIN llm_usage u ON u.run_id = r.id WHERE ${sql} ORDER BY 1`,
      values,
    ),
  ]);
  return {
    sources: sources.rows.sort((a, b) => a.name.localeCompare(b.name)),
    models: models.rows.map((row) => row.model),
  };
}
