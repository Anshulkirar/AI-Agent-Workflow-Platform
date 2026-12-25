import type { Queryable } from "@agentflow/db";
import { internalHeaders } from "@agentflow/tenancy";
import type { AnalyticsReport, CreditUsage } from "@agentflow/types";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { Config } from "../../config.js";
import * as repository from "./analytics.repository.js";
import { addDays, analyticsQuerySchema, daysIn } from "./analytics.schemas.js";

type LedgerReport = { total: number; unattributed: number; byCategory: CreditUsage["byCategory"]; daily: CreditUsage["daily"] };

/** Auth owns the credit ledger, so it is asked rather than read. A report without credits beats none. */
async function creditUsage(
  config: Config,
  log: FastifyBaseLogger,
  filter: repository.RunFilter,
  previous: { from: string; to: string },
): Promise<CreditUsage | null> {
  const ask = async (range: { from: string; to: string }) => {
    const response = await fetch(`${config.AUTH_SERVICE_URL.replace(/\/$/, "")}/internal/usage/report`, {
      method: "POST",
      headers: { "content-type": "application/json", ...internalHeaders(config.INTERNAL_API_TOKEN) },
      body: JSON.stringify({
        organizationId: filter.organizationId,
        workspaceId: filter.workspaceId ?? undefined,
        timezone: filter.timezone,
        ...range,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Usage report returned ${response.status}`);
    return (await response.json()) as LedgerReport;
  };
  try {
    const [current, before] = await Promise.all([ask({ from: filter.from, to: filter.to }), ask(previous)]);
    return { ...current, previousTotal: before.total };
  } catch (error) {
    log.warn({ err: error }, "credit usage unavailable");
    return null;
  }
}

export function analyticsRoutes(app: FastifyInstance, db: Queryable, config: Config) {
  app.get("/runs/analytics", { config: { permission: "analytics:read" } }, async (request): Promise<AnalyticsReport> => {
    const { workspaceId, ...query } = analyticsQuerySchema.parse(request.query);
    // The organization always comes from the verified tenant, so naming another organization's
    // workspace here matches nothing. Members can see every workspace in their own organization.
    const filter: repository.RunFilter = {
      ...query,
      organizationId: request.tenant.organizationId,
      workspaceId: workspaceId === "all" ? null : (workspaceId ?? request.tenant.workspaceId),
    };
    const days = daysIn(filter.from, filter.to);
    const previous = { from: addDays(filter.from, -days), to: addDays(filter.from, -1) };

    const [summary, before, byDay, sources, models, failed, options, credits] = await Promise.all([
      repository.totals(db, filter),
      repository.totals(db, { ...filter, ...previous }),
      repository.daily(db, filter),
      repository.bySource(db, filter),
      repository.byModel(db, filter),
      repository.failures(db, filter),
      repository.options(db, filter),
      creditUsage(config, request.log, filter, previous),
    ]);

    return {
      range: { from: filter.from, to: filter.to, timezone: filter.timezone, previousFrom: previous.from, previousTo: previous.to },
      summary,
      previous: before,
      daily: Array.from({ length: days }, (_, index) => {
        const date = addDays(filter.from, index);
        return { date, ...(byDay.get(date) ?? repository.toTotals()) };
      }),
      sources,
      models,
      ...failed,
      credits,
      options,
    };
  });
}
