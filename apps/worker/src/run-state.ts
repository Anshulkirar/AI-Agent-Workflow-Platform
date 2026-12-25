/*
 * The database side of exactly-once results. The queue may deliver a run more than once, so the
 * run row decides: finished runs are skipped, and `attempt` fences off a worker that lost its lease.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- column types depend on each query
type Row = Record<string, any>;
type Database = { query: (sql: string, values: unknown[]) => Promise<{ rows: Row[]; rowCount?: number | null }> };

// Time spent waiting for an approval is not execution time.
const DURATION = "GREATEST(0, EXTRACT(EPOCH FROM (now() - COALESCE(started_at, now()))) * 1000 - waiting_ms)::integer";

export async function failRun(db: Database, id: string, message: string, code: string | null = null) {
  const result = await db.query(
    `UPDATE execution_runs SET status = 'failed', error_message = $2, error_code = $3, completed_at = now(),
     duration_ms = ${DURATION}, updated_at = now() WHERE id = $1 AND status IN ('queued', 'running')`,
    [id, message, code],
  );
  return Boolean(result.rowCount);
}

/**
 * Takes the run for a new attempt. Null when there is nothing to do. A run still marked running
 * was interrupted: it runs again unless that could repeat a tool's side effects.
 */
export async function beginRun(db: Database, id: string, maxDeliveries: number): Promise<{ attempt: number } | { failed: string } | null> {
  const { rows } = await db.query("SELECT status, attempt, max_attempts FROM execution_runs WHERE id = $1", [id]);
  const run = rows[0];
  if (!run || !["queued", "running"].includes(run.status)) return null;

  if (run.status === "running") {
    // A run that has paused keeps its finished nodes' results, so those tools are not called again.
    const tools = await db.query(
      `SELECT 1 FROM workflow_node_runs n JOIN execution_runs r ON r.id = n.run_id
       WHERE n.run_id = $1 AND n.node_kind = 'tool' AND n.status <> 'skipped'
         AND (r.graph IS NULL OR n.status <> 'completed') LIMIT 1`,
      [id],
    );
    const reason = tools.rows.length
      ? "The worker stopped after a tool had been called. The run was not repeated, to avoid doing the same thing twice."
      : run.attempt >= Math.max(run.max_attempts, maxDeliveries)
        ? "The worker stopped during every attempt."
        : null;
    if (reason) return (await failRun(db, id, reason, "WORKER_INTERRUPTED")) ? { failed: reason } : null;
  }

  const taken = await db.query(
    `UPDATE execution_runs SET status = 'running', attempt = attempt + 1, started_at = COALESCE(started_at, now()), updated_at = now()
     WHERE id = $1 AND status = $2 AND attempt = $3 RETURNING attempt`,
    [id, run.status, run.attempt],
  );
  return taken.rows[0] ? { attempt: taken.rows[0].attempt } : null;
}

export async function completeRun(db: Database, id: string, attempt: number, output: unknown) {
  const result = await db.query(
    `UPDATE execution_runs SET status = 'completed', output = $3, error_message = NULL, error_code = NULL,
     completed_at = now(), duration_ms = ${DURATION}, updated_at = now()
     WHERE id = $1 AND status = 'running' AND attempt = $2`,
    [id, attempt, JSON.stringify(output)],
  );
  return Boolean(result.rowCount);
}

/** "retry" or "failed"; null when this attempt no longer owns the run (cancelled or taken over). */
export async function endAttempt(db: Database, id: string, attempt: number, message: string, code: string | null, permanent: boolean) {
  const result = await db.query(
    `UPDATE execution_runs SET
       status = CASE WHEN $5 OR attempt >= max_attempts THEN 'failed' ELSE 'queued' END,
       completed_at = CASE WHEN $5 OR attempt >= max_attempts THEN now() END,
       error_message = $3, error_code = $4, updated_at = now()
     WHERE id = $1 AND status = 'running' AND attempt = $2 RETURNING status`,
    [id, attempt, message, code, permanent],
  );
  const status = result.rows[0]?.status;
  return status ? (status === "queued" ? "retry" : "failed") : null;
}

/** Runs that should be in the queue. A producer may have stopped between saving and pushing one. */
export async function unfinishedRuns(db: Database): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT id FROM execution_runs
     WHERE (status = 'queued' AND updated_at < now() - interval '1 minute')
        OR (status = 'running' AND updated_at < now() - interval '65 minutes')
     ORDER BY created_at LIMIT 1000`,
    [],
  );
  return rows.map((row) => row.id);
}
