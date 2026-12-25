/*
 * Delay, sub-workflow and loop nodes. None of them holds a worker while it waits: the node records
 * what it waits for, the run is stored as `waiting`, and `wakeRuns` queues it again once that has
 * happened. The database is the schedule, so nothing is lost when a worker or Redis restarts.
 * A loop runs its body workflow as one child run after another; graphs themselves stay acyclic.
 */
import { withTransaction, type Pool } from "@agentflow/db";
import type { TenantScope } from "@agentflow/types";
import { FLOW_LIMITS, LOOP_MODES, type LoopMode } from "@agentflow/types";
import { NodeSuspended, runGraph, type WorkflowGraph, type WorkflowNode } from "./workflow-engine.js";

export type FlowRun = TenantScope & {
  id: string;
  userId: string;
  attempt: number;
  timeoutMs: number;
};

export type ChildDeps = {
  db: Pool;
  /** The workflow as it is now, or one version of it. Limited to the run's workspace. */
  lookupWorkflow: (id: string, scope: TenantScope, version?: number) => Promise<{ name: string; version: number; graph: WorkflowGraph }>;
  enqueue: (runId: string) => Promise<unknown>;
};

const ACTIVE = ["queued", "running", "waiting", "waiting_approval"];

export async function saveNodeRun(
  db: Pool, runId: string, node: WorkflowNode, status: string, input: unknown, output: unknown, error: string | null, attempt: number, maxAttempts = 1,
) {
  await db.query(
    `INSERT INTO workflow_node_runs (run_id,node_id,node_kind,status,input,output,error_message,attempt,max_attempts,started_at,completed_at,updated_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,
       CASE WHEN $4::text IS NOT NULL THEN now() ELSE NULL END,
       CASE WHEN $4 IN ('completed','failed','cancelled','skipped') THEN now() ELSE NULL END,now())
     ON CONFLICT (run_id,node_id) DO UPDATE SET status=$4,node_kind=$3,input=$5,output=$6::jsonb,error_message=$7,
       attempt=$8,completed_at=CASE WHEN $4 IN ('completed','failed','cancelled','skipped') THEN COALESCE(workflow_node_runs.completed_at,now()) ELSE NULL END,updated_at=now()`,
    [runId, node.id, node.data.kind, status, JSON.stringify(input ?? {}), output === null || output === undefined ? null : JSON.stringify(output), error, attempt, maxAttempts],
  );
}

/** Runs one segment of a workflow run: from its start, or from where it last stopped. */
export async function runWorkflowSegment(
  db: Pool,
  run: FlowRun,
  input: unknown,
  /** The workflow's current graph; not asked for when the run already has its own. */
  currentGraph: () => Promise<{ graph: WorkflowGraph; version?: number }>,
  runNode: (node: WorkflowNode, input: unknown, timeoutMs: number) => Promise<unknown>,
) {
  // A run that has paused, or a child run, keeps the graph it was given and what it already did.
  const snapshot = (await db.query<{ graph: WorkflowGraph | null }>("SELECT graph FROM execution_runs WHERE id = $1", [run.id])).rows[0]?.graph;
  const finished = new Map<string, unknown>();
  let graph = snapshot;
  if (graph) {
    const done = await db.query<{ node_id: string; output: unknown }>("SELECT node_id, output FROM workflow_node_runs WHERE run_id = $1 AND status = 'completed'", [run.id]);
    for (const node of done.rows) finished.set(node.node_id, node.output);
  } else {
    const current = await currentGraph();
    graph = current.graph;
    await db.query("UPDATE execution_runs SET workflow_version = $2 WHERE id = $1", [run.id, current.version ?? null]);
  }
  return runGraph(graph, input, run.timeoutMs, {
    beforeLayer: async () => {
      const current = await db.query<{ status: string }>("SELECT status FROM execution_runs WHERE id=$1", [run.id]);
      if (current.rows[0]?.status === "cancelled") throw new Error("Workflow execution cancelled");
    },
    saveNode: (node, status, nodeInput, output, error, attempt) => saveNodeRun(db, run.id, node, status, nodeInput, output, error, attempt),
    runNode,
  }, finished);
}

/** Passes its input on once the time is up. The first visit fixes the time. */
export async function runDelayNode(db: Pool, runId: string, node: WorkflowNode, input: unknown) {
  const seconds = Number(node.data.config?.seconds ?? 0);
  if (!(seconds >= 0 && seconds <= FLOW_LIMITS.maxDelaySeconds)) {
    throw new Error(`A delay must be between 0 and ${FLOW_LIMITS.maxDelaySeconds} seconds.`);
  }
  const { rows } = await db.query<{ due: boolean }>(
    `UPDATE workflow_node_runs SET wake_at = COALESCE(wake_at, now() + make_interval(secs => $3))
     WHERE run_id = $1 AND node_id = $2 RETURNING wake_at <= now() AS due`,
    [runId, node.id, seconds],
  );
  if (!rows[0]?.due) throw new NodeSuspended();
  return input;
}

type NodeState = {
  runAttempt: number;
  index: number;
  tries: number;
  results: unknown[];
  /** Fixed by the first child, so every iteration runs the same version. */
  version?: number;
};

const clamp = (value: unknown, fallback: number, min: number, max: number) => {
  const number = Math.trunc(Number(value));
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
};

const parsed = (value: unknown) => {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as unknown; } catch { return value; }
};

const field = (value: unknown, path: string) =>
  path.split(".").filter(Boolean).reduce<unknown>((current, key) => {
    const object = parsed(current);
    return typeof object === "object" && object !== null && Object.hasOwn(object, key) ? (object as Record<string, unknown>)[key] : undefined;
  }, parsed(value));

/** A sub-workflow node returns its child's output; a loop node collects one child run per iteration. */
export async function runChildNode(deps: ChildDeps, run: FlowRun, node: WorkflowNode, input: unknown): Promise<unknown> {
  const { db } = deps;
  const config = node.data.config ?? {};
  const loop = node.data.kind === "loop";
  const workflowId = String(config.workflowId ?? "");
  if (!workflowId) throw new Error("Choose a workflow for this node to run.");
  const mode = (loop ? String(config.mode || "forEach") : "once") as LoopMode | "once";
  if (loop && !LOOP_MODES.includes(mode as LoopMode)) throw new Error(`Unknown loop mode: ${mode}`);
  const limit = clamp(config.maxIterations, FLOW_LIMITS.defaultIterations, 1, FLOW_LIMITS.maxIterations);
  const times = clamp(config.times, 1, 1, FLOW_LIMITS.maxIterations);
  const retries = clamp(config.retries, 0, 0, FLOW_LIMITS.maxRetries);

  let items: unknown[] = [];
  if (mode === "forEach") {
    const list = parsed(field(input, String(config.itemsField ?? "")));
    if (!Array.isArray(list)) throw new Error("The loop needs a list to go through.");
    items = list;
  }
  if (mode === "forEach" && items.length > limit) throw new Error(`The list has ${items.length} items; this loop allows ${limit}.`);
  if (mode === "times" && times > limit) throw new Error(`The loop is set to ${times} iterations; its limit is ${limit}.`);

  const row = (await db.query<{ child_run_id: string | null; state: NodeState | null }>(
    "SELECT child_run_id, state FROM workflow_node_runs WHERE run_id = $1 AND node_id = $2", [run.id, node.id],
  )).rows[0];
  const previousChild = row?.child_run_id ?? null;
  const state: NodeState = row?.state ?? { runAttempt: run.attempt, index: 0, tries: 0, results: [] };
  const done = () =>
    mode === "forEach" ? { results: state.results, iterations: state.index } : { result: state.results.at(-1), iterations: state.index };

  if (previousChild) {
    const child = (await db.query<{ status: string; output: unknown; error_message: string | null }>(
      "SELECT status, output, error_message FROM execution_runs WHERE id = $1", [previousChild],
    )).rows[0];
    if (child && ACTIVE.includes(child.status)) throw new NodeSuspended();
    if (child?.status === "completed") {
      if (!loop) return child.output;
      // Only forEach returns every result; the others carry the latest one forward.
      state.results = mode === "forEach" ? [...state.results, child.output] : [child.output];
      state.index += 1;
      state.tries = 0;
      if (Buffer.byteLength(JSON.stringify(state.results)) > FLOW_LIMITS.maxLoopResultBytes) throw new Error("The loop's results are too large.");
      if (mode === "forEach" && state.index >= items.length) return done();
      if (mode === "times" && state.index >= times) return done();
      if (mode === "until") {
        const value = field(child.output, String(config.untilField ?? ""));
        const equals = String(config.untilEquals ?? "");
        if (equals === "" ? Boolean(value) : String(value) === equals) return done();
        if (state.index >= limit) throw new Error(`The loop reached its limit of ${limit} iterations without meeting its condition.`);
      }
    } else if (state.runAttempt !== run.attempt) {
      // The whole run is being tried again: this node gets its retries afresh.
      state.tries = 0;
    } else if (state.tries < retries) {
      state.tries += 1;
    } else {
      throw new Error(`Sub-workflow ${child?.status ?? "missing"}: ${child?.error_message ?? "no result"}`);
    }
  }
  state.runAttempt = run.attempt;
  if (mode === "forEach" && !items.length) return done();

  const childInput = mode === "once" ? input
    : mode === "forEach" ? { item: items[state.index], index: state.index }
    : state.index === 0 ? input : state.results.at(-1);
  await startChild(deps, run, node, workflowId, childInput, state, previousChild);
  throw new NodeSuspended();
}

async function startChild(
  { db, lookupWorkflow, enqueue }: ChildDeps, run: FlowRun, node: WorkflowNode, workflowId: string, input: unknown, state: NodeState, previousChild: string | null,
) {
  // This run and everything above it. A workflow that is already running cannot start itself again.
  const { rows: lineage } = await db.query<{ source_id: string; depth: number; root_run_id: string | null; id: string }>(
    `WITH RECURSIVE line AS (
       SELECT id, parent_run_id, source_type, source_id, depth, root_run_id, 0 AS up FROM execution_runs WHERE id = $1
       UNION ALL
       SELECT p.id, p.parent_run_id, p.source_type, p.source_id, p.depth, p.root_run_id, line.up + 1
       FROM execution_runs p JOIN line ON p.id = line.parent_run_id WHERE line.up < $2)
     SELECT id, source_id, depth, root_run_id FROM line ORDER BY up`,
    [run.id, FLOW_LIMITS.maxDepth + 1],
  );
  const self = lineage[0]!;
  if (lineage.some((ancestor) => ancestor.source_id === workflowId)) throw new Error("A workflow cannot run itself, directly or through another workflow.");
  if (self.depth + 1 > FLOW_LIMITS.maxDepth) throw new Error(`Sub-workflows can be nested ${FLOW_LIMITS.maxDepth} levels at most.`);
  const root = self.root_run_id ?? self.id;
  const started = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM execution_runs WHERE root_run_id = $1", [root]);
  if (started.rows[0]!.count >= FLOW_LIMITS.maxChildRuns) throw new Error(`One run can start ${FLOW_LIMITS.maxChildRuns} child runs at most.`);

  const workflow = await lookupWorkflow(workflowId, run, state.version ?? (Number(node.data.config?.version) || undefined));
  state.version = workflow.version;

  const childId = await withTransaction(db, async (tx) => {
    // Two workers may hold the same run for a moment: only one of them starts the child.
    const locked = await tx.query<{ child_run_id: string | null }>(
      "SELECT child_run_id FROM workflow_node_runs WHERE run_id = $1 AND node_id = $2 FOR UPDATE", [run.id, node.id],
    );
    if ((locked.rows[0]?.child_run_id ?? null) !== previousChild) return null;
    const child = await tx.query<{ id: string }>(
      `INSERT INTO execution_runs (user_id, organization_id, workspace_id, source_type, source_id, source_name, trigger, input,
         timeout_ms, max_attempts, parent_run_id, parent_node_id, root_run_id, depth, graph, workflow_version)
       VALUES ($1, $2, $3, 'workflow', $4, $5, 'subworkflow', $6, $7, 1, $8, $9, $10, $11, $12, $13) RETURNING id`,
      [run.userId, run.organizationId, run.workspaceId, workflowId, workflow.name, JSON.stringify(input ?? {}), run.timeoutMs,
        run.id, node.id, root, self.depth + 1, JSON.stringify(workflow.graph), workflow.version],
    );
    await tx.query(
      "UPDATE workflow_node_runs SET child_run_id = $3, state = $4, updated_at = now() WHERE run_id = $1 AND node_id = $2",
      [run.id, node.id, child.rows[0]!.id, JSON.stringify(state)],
    );
    return child.rows[0]!.id;
  });
  // Lost pushes are found by the unfinished-run sweep.
  if (childId) await enqueue(childId);
}

/** Records that a run was started by a node of another run. */
export async function linkChild(db: Pool, parentId: string, nodeId: string, childId: string) {
  await db.query(
    `UPDATE execution_runs c SET parent_run_id = p.id, parent_node_id = $2, root_run_id = COALESCE(p.root_run_id, p.id), depth = p.depth + 1
     FROM execution_runs p WHERE p.id = $1 AND c.id = $3`,
    [parentId, nodeId, childId],
  );
}

/** Queues every waiting run whose delay is over or whose child run has ended. Returns them. */
export async function wakeRuns(db: Pool): Promise<string[]> {
  // Waiting isn't an attempt, so the one the pause used is given back.
  const { rows } = await db.query<{ id: string }>(
    `UPDATE execution_runs r SET status = 'queued', attempt = GREATEST(r.attempt - 1, 0),
       waiting_ms = r.waiting_ms + COALESCE(EXTRACT(EPOCH FROM (now() - r.paused_at)) * 1000, 0)::bigint,
       paused_at = NULL, updated_at = now()
     WHERE r.status = 'waiting' AND EXISTS (
       SELECT 1 FROM workflow_node_runs n LEFT JOIN execution_runs c ON c.id = n.child_run_id
       WHERE n.run_id = r.id AND n.status = 'waiting'
         AND (n.wake_at <= now() OR c.status IN ('completed', 'failed', 'cancelled')))
     RETURNING r.id`,
  );
  return rows.map((row) => row.id);
}

/**
 * Cancels what is left below a failed or cancelled run, however it ended. One level per call, so
 * repeated calls reach the whole tree.
 */
export async function cancelOrphans(db: Pool): Promise<number> {
  const result = await db.query(
    `WITH orphans AS (
       UPDATE execution_runs c SET status = 'cancelled', completed_at = now(), paused_at = NULL, updated_at = now(),
         error_message = 'The run that started this one ended.'
       FROM execution_runs p
       WHERE p.id = c.parent_run_id AND p.status IN ('failed', 'cancelled')
         AND c.status IN ('queued', 'running', 'waiting', 'waiting_approval')
       RETURNING c.id),
     nodes AS (
       UPDATE workflow_node_runs SET status = 'cancelled', completed_at = now(), updated_at = now()
       WHERE run_id IN (SELECT id FROM orphans) AND status IN ('pending', 'queued', 'running', 'waiting')),
     approvals AS (
       UPDATE run_approvals SET status = 'cancelled', decided_at = now()
       WHERE run_id IN (SELECT id FROM orphans) AND status = 'pending' RETURNING id),
     events AS (
       INSERT INTO approval_events (approval_id, action) SELECT id, 'cancelled' FROM approvals)
     SELECT id FROM orphans`,
  );
  return result.rows.length;
}
