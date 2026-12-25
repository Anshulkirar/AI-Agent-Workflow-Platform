// Turns workflow triggers into runs. Any number of workers may run this at once: rows are claimed
// with SKIP LOCKED, and unique keys make every step safe to repeat after a crash.
//
//   fire       due schedule       -> pending event      (workflow database, one transaction)
//   dispatch   pending event      -> run, queued        (execution database and Redis)
//   reconcile  dispatched event   <- how the run ended  (copied into the trigger history)
//
// Webhooks enter at "dispatch": the workflow service writes their pending events itself.
import { withTransaction, type Pool, type PoolClient } from "@agentflow/db";
import { nextRun } from "@agentflow/schedule";

export type SchedulerDeps = {
  workflowDb: Pool;
  executionDb: Pool;
  /** Puts a run on the execution queue unless it is already there. */
  enqueue: (runId: string) => Promise<unknown>;
};

const BATCH = 50;
const MAX_ATTEMPTS = 8;

/**
 * Records every schedule that is due and moves it on. Occurrences missed while no worker was
 * running collapse into one firing, so an outage doesn't end in a burst of runs.
 */
export function fireDueSchedules({ workflowDb }: SchedulerDeps, now = new Date()) {
  return withTransaction(workflowDb, async (tx) => {
    const { rows } = await tx.query<{
      id: string;
      cron: string;
      timezone: string;
      input: unknown;
      next_run_at: Date;
      workflow_status: string;
    }>(
      `SELECT t.id, t.cron, t.timezone, t.input, t.next_run_at, w.status AS workflow_status
       FROM workflow_triggers t JOIN workflows w ON w.id = t.workflow_id
       WHERE t.type = 'schedule' AND t.enabled AND t.next_run_at <= $1
       ORDER BY t.next_run_at LIMIT ${BATCH}
       FOR UPDATE OF t SKIP LOCKED`,
      [now],
    );
    for (const due of rows) {
      const active = due.workflow_status === "active";
      await tx.query(
        `INSERT INTO workflow_trigger_events (trigger_id, source, scheduled_for, input, status, reason, finished_at)
         VALUES ($1, 'schedule', $2, $3, $4, $5, CASE WHEN $4 = 'skipped' THEN now() END)
         ON CONFLICT (trigger_id, scheduled_for) DO NOTHING`,
        [due.id, due.next_run_at, JSON.stringify(due.input), active ? "pending" : "skipped", active ? null : "The workflow is not active."],
      );
      let next: Date | null = null;
      try {
        next = nextRun(due.cron, due.timezone, now);
      } catch {
        // Left without a next run rather than blocking every other schedule.
      }
      await tx.query("UPDATE workflow_triggers SET next_run_at = $2, last_fired_at = now() WHERE id = $1", [due.id, next]);
    }
    return rows.length;
  });
}

type PendingEvent = {
  id: string;
  source: "schedule" | "webhook";
  input: unknown;
  attempts: number;
  workflow_id: string;
  workflow_name: string;
  organization_id: string;
  workspace_id: string;
  created_by: string;
  enabled: boolean;
};

/** The run for an event: created on the first try, found again on any later one. */
async function runFor(executionDb: Pool, event: PendingEvent): Promise<string> {
  const key = `trigger-event:${event.id}`;
  const inserted = await executionDb.query<{ id: string }>(
    `INSERT INTO execution_runs (user_id, source_type, source_id, source_name, trigger, input, organization_id, workspace_id, idempotency_key)
     VALUES ($1, 'workflow', $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (organization_id, workspace_id, user_id, idempotency_key) DO NOTHING RETURNING id`,
    [event.created_by, event.workflow_id, event.workflow_name, event.source, JSON.stringify(event.input), event.organization_id, event.workspace_id, key],
  );
  if (inserted.rows[0]) return inserted.rows[0].id;
  const existing = await executionDb.query<{ id: string }>(
    "SELECT id FROM execution_runs WHERE organization_id = $1 AND workspace_id = $2 AND user_id = $3 AND idempotency_key = $4",
    [event.organization_id, event.workspace_id, event.created_by, key],
  );
  return existing.rows[0]!.id;
}

async function dispatch(tx: PoolClient, { executionDb, enqueue }: SchedulerDeps, event: PendingEvent) {
  if (!event.enabled) {
    await tx.query(
      "UPDATE workflow_trigger_events SET status = 'skipped', reason = 'The trigger was disabled.', finished_at = now() WHERE id = $1",
      [event.id],
    );
    return;
  }
  try {
    const runId = await runFor(executionDb, event);
    await enqueue(runId);
    await tx.query(
      "UPDATE workflow_trigger_events SET status = 'dispatched', run_id = $2, run_status = 'queued', reason = NULL WHERE id = $1",
      [event.id, runId],
    );
  } catch (error) {
    const attempts = event.attempts + 1;
    const failed = attempts >= MAX_ATTEMPTS;
    await tx.query(
      `UPDATE workflow_trigger_events SET attempts = $2, status = $3, reason = $4,
         next_attempt_at = now() + make_interval(secs => $5), finished_at = CASE WHEN $3 = 'failed' THEN now() END
       WHERE id = $1`,
      [event.id, attempts, failed ? "failed" : "pending", "The run could not be started.", Math.min(300, 2 ** attempts)],
    );
    throw error;
  }
}

/** Starts runs for pending events. Returns how many it looked at. */
export function dispatchPending(deps: SchedulerDeps, onError: (eventId: string, error: unknown) => void = () => {}) {
  return withTransaction(deps.workflowDb, async (tx) => {
    const { rows } = await tx.query<PendingEvent>(
      `SELECT e.id, e.source, e.input, e.attempts, t.workflow_id, w.name AS workflow_name,
              t.organization_id, t.workspace_id, t.created_by, t.enabled
       FROM workflow_trigger_events e
       JOIN workflow_triggers t ON t.id = e.trigger_id
       JOIN workflows w ON w.id = t.workflow_id
       WHERE e.status = 'pending' AND e.next_attempt_at <= now()
       ORDER BY e.next_attempt_at LIMIT ${BATCH}
       FOR UPDATE OF e SKIP LOCKED`,
    );
    for (const event of rows) {
      // One failure (already recorded on its row) must not hold back the rest.
      await dispatch(tx, deps, event).catch((error) => onError(event.id, error));
    }
    return rows.length;
  });
}

/** Copies run results into the history until each run reaches a final state. */
export async function reconcile({ workflowDb, executionDb }: SchedulerDeps) {
  const open = await workflowDb.query<{ run_id: string }>(
    `SELECT run_id FROM workflow_trigger_events
     WHERE status = 'dispatched' AND finished_at IS NULL ORDER BY random() LIMIT 500`,
  );
  if (!open.rows.length) return;
  const runs = await executionDb.query<{ id: string; status: string; error_message: string | null; completed_at: Date | null }>(
    "SELECT id, status, error_message, completed_at FROM execution_runs WHERE id = ANY($1::uuid[])",
    [open.rows.map((row) => row.run_id)],
  );
  for (const run of runs.rows) {
    const final = ["completed", "failed", "cancelled"].includes(run.status);
    await workflowDb.query(
      "UPDATE workflow_trigger_events SET run_status = $2, run_error = $3, finished_at = $4 WHERE run_id = $1",
      [run.id, run.status, run.status === "failed" ? run.error_message : null, final ? (run.completed_at ?? new Date()) : null],
    );
  }
}

type Log = (level: "info" | "error", event: string, fields: Record<string, unknown>) => void;

export function startScheduler(deps: SchedulerDeps, { intervalMs, log }: { intervalMs: number; log: Log }) {
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  // Each step on its own: a broken execution database must not stop schedules being recorded.
  const step = async (name: string, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      log("error", "scheduler_failed", { step: name, error: message(error) });
    }
  };
  let ticking = false;
  const timer = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    await step("fire", () => fireDueSchedules(deps));
    await step("dispatch", () =>
      dispatchPending(deps, (eventId, error) => log("error", "trigger_dispatch_failed", { eventId, error: message(error) })),
    );
    await step("reconcile", () => reconcile(deps));
    ticking = false;
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
