import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { createPool } from "@agentflow/db";
import { FLOW_LIMITS } from "@agentflow/types";
import { pauseRun } from "../src/approvals.js";
import { cancelOrphans, runChildNode, runDelayNode, runWorkflowSegment, wakeRuns, type ChildDeps } from "../src/flow-nodes.js";
import { beginRun, completeRun, endAttempt } from "../src/run-state.js";
import { executeLocalNode, WorkflowPaused, type WorkflowGraph, type WorkflowNode } from "../src/workflow-engine.js";

const url = process.env.EXECUTION_TEST_DATABASE_URL;
const SCHEMA = "flow_nodes_test";
const ORG = "22222222-2222-4222-8222-222222222222";
const WORKSPACE = "33333333-3333-4333-8333-333333333333";
const USER = "44444444-4444-4444-8444-444444444444";
const wf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** input -> the given nodes in a line -> output. A "fail" node is a tool stand-in the test controls. */
function graph(...middle: { kind: string; config?: Record<string, unknown> }[]): WorkflowGraph {
  const nodes: WorkflowNode[] = [{ kind: "input" }, ...middle, { kind: "output" }].map((data, index) => ({ id: `n${index}`, data }));
  return { nodes, edges: nodes.slice(1).map((node, index) => ({ id: `e${index}`, source: `n${index}`, target: node.id })) };
}

describe("delay, sub-workflow and loop execution", { skip: !url && "EXECUTION_TEST_DATABASE_URL is not set" }, () => {
  const db = url ? createPool(`${url}${url.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c search_path=${SCHEMA}`)}`) : (null as never);
  const workflows = new Map<string, WorkflowGraph>();
  const lookups: (number | undefined)[] = [];
  const queue: string[] = [];
  let failures = 0;

  const deps: ChildDeps = {
    db,
    lookupWorkflow: async (id, _scope, version) => {
      lookups.push(version);
      const found = workflows.get(id);
      if (!found) throw new Error("Workflow source returned 404");
      return { name: id, version: version ?? 7, graph: found };
    },
    enqueue: async (id) => void queue.push(id),
  };

  /** What the worker does with one queued run. */
  async function step(id: string) {
    const started = await beginRun(db, id, 3);
    if (!started || "failed" in started) return;
    const row = (await db.query("SELECT * FROM execution_runs WHERE id = $1", [id])).rows[0]!;
    const run = { id, attempt: started.attempt, userId: USER, organizationId: ORG, workspaceId: WORKSPACE, timeoutMs: 10_000 };
    try {
      const output = await runWorkflowSegment(db, run, row.input, async () => ({ graph: workflows.get(row.source_id)!, version: 1 }), async (node, input) => {
        if (node.data.kind === "delay") return runDelayNode(db, id, node, input);
        if (node.data.kind === "subworkflow" || node.data.kind === "loop") return runChildNode(deps, run, node, input);
        if (node.data.kind === "fail") {
          if (failures-- > 0) throw new Error("boom");
          return input;
        }
        if (node.data.kind === "increment") return { n: (input as { n: number }).n + 1 };
        return executeLocalNode(node, input)!.output;
      });
      await completeRun(db, id, started.attempt, output);
    } catch (error) {
      if (error instanceof WorkflowPaused) await pauseRun(db, run, error.graph, error.requests);
      else await endAttempt(db, id, started.attempt, (error as Error).message, null, false);
    }
  }

  /** Runs the queue and the wake sweep until nothing more can happen without time passing. */
  async function drain() {
    for (let round = 0; round < 500; round++) {
      while (queue.length) await step(queue.shift()!);
      const orphans = await cancelOrphans(db);
      queue.push(...(await wakeRuns(db)));
      if (!queue.length && !orphans) return;
    }
    throw new Error("Runs never settled");
  }

  async function start(workflowId: string, input: unknown = {}, maxAttempts = 1) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO execution_runs (user_id, organization_id, workspace_id, source_type, source_id, input, max_attempts)
       VALUES ($1, $2, $3, 'workflow', $4, $5, $6) RETURNING id`,
      [USER, ORG, WORKSPACE, workflowId, JSON.stringify(input), maxAttempts],
    );
    queue.push(rows[0]!.id);
    return rows[0]!.id;
  }
  const get = async (id: string) => (await db.query("SELECT * FROM execution_runs WHERE id = $1", [id])).rows[0]!;
  const childrenOf = async (id: string) => (await db.query("SELECT * FROM execution_runs WHERE parent_run_id = $1 ORDER BY created_at, id", [id])).rows;
  const elapse = () => db.query("UPDATE workflow_node_runs SET wake_at = now() WHERE wake_at IS NOT NULL");

  before(async () => {
    await db.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
    const directory = new URL("../../execution/migrations/", import.meta.url);
    for (const file of readdirSync(directory).sort()) {
      await db.query(readFileSync(new URL(file, directory), "utf8").split("-- Down Migration")[0]!);
    }
  });
  beforeEach(async () => {
    await db.query("TRUNCATE execution_runs CASCADE");
    workflows.clear();
    lookups.length = queue.length = failures = 0;
    workflows.set(wf(2), graph({ kind: "increment" }));
  });
  after(async () => {
    await db.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
    await db.end();
  });

  it("waits out a delay without holding the run, then passes its input on", async () => {
    workflows.set(wf(1), graph({ kind: "delay", config: { seconds: 3600 } }));
    const id = await start(wf(1), { a: 1 });
    await drain();
    assert.equal((await get(id)).status, "waiting");
    await elapse();
    await drain();
    const run = await get(id);
    assert.equal(run.status, "completed");
    assert.deepEqual(run.output, { a: 1 });
    assert.equal(run.attempt, 1, "waiting is not an attempt");
  });

  it("passes input to a sub-workflow and its output back, and records the relationship", async () => {
    workflows.set(wf(1), graph({ kind: "subworkflow", config: { workflowId: wf(2) } }, { kind: "increment" }));
    const id = await start(wf(1), { n: 1 });
    await drain();
    assert.deepEqual((await get(id)).output, { n: 3 });
    const [child] = await childrenOf(id);
    assert.equal(child.parent_node_id, "n1");
    assert.equal(child.root_run_id, id);
    assert.equal(child.depth, 1);
    assert.deepEqual(child.input, { n: 1 });
    assert.deepEqual(child.output, { n: 2 });
  });

  it("loops over a list, in order, on one version of the body", async () => {
    workflows.set(wf(2), graph());
    workflows.set(wf(1), graph({ kind: "loop", config: { workflowId: wf(2), mode: "forEach", itemsField: "list" } }));
    const id = await start(wf(1), { list: ["a", "b", "c"] });
    await drain();
    const output = (await get(id)).output;
    assert.deepEqual(output.results, [{ item: "a", index: 0 }, { item: "b", index: 1 }, { item: "c", index: 2 }]);
    assert.equal((await childrenOf(id)).length, 3);
    assert.deepEqual(lookups, [undefined, 7, 7]);
  });

  it("repeats a set number of times, or until a condition holds, feeding each result forward", async () => {
    workflows.set(wf(1), graph({ kind: "loop", config: { workflowId: wf(2), mode: "times", times: 3 } }));
    const fixed = await start(wf(1), { n: 0 });
    await drain();
    assert.deepEqual((await get(fixed)).output, { result: { n: 3 }, iterations: 3 });

    workflows.set(wf(3), graph({ kind: "loop", config: { workflowId: wf(2), mode: "until", untilField: "n", untilEquals: "2" } }));
    const until = await start(wf(3), { n: 0 });
    await drain();
    assert.deepEqual((await get(until)).output, { result: { n: 2 }, iterations: 2 });
  });

  it("fails a loop that reaches its limit, and refuses a list longer than it", async () => {
    workflows.set(wf(1), graph({ kind: "loop", config: { workflowId: wf(2), mode: "until", untilField: "n", untilEquals: "-1", maxIterations: 4 } }));
    const endless = await start(wf(1), { n: 0 });
    await drain();
    assert.match((await get(endless)).error_message, /limit of 4/);
    assert.equal((await childrenOf(endless)).length, 4);

    workflows.set(wf(3), graph({ kind: "loop", config: { workflowId: wf(2), maxIterations: 2 } }));
    const long = await start(wf(3), [1, 2, 3]);
    await drain();
    assert.match((await get(long)).error_message, /allows 2/);
    assert.equal((await childrenOf(long)).length, 0);
  });

  it("refuses a workflow that would run itself, and nesting past the depth limit", async () => {
    workflows.set(wf(1), graph({ kind: "subworkflow", config: { workflowId: wf(3) } }));
    workflows.set(wf(3), graph({ kind: "subworkflow", config: { workflowId: wf(1) } }));
    const id = await start(wf(1));
    await drain();
    assert.match((await get(id)).error_message, /cannot run itself/);
    assert.equal((await db.query("SELECT 1 FROM execution_runs")).rows.length, 2);

    for (let level = 10; level < 20; level++) workflows.set(wf(level), graph({ kind: "subworkflow", config: { workflowId: wf(level + 1) } }));
    const deep = await start(wf(10));
    await drain();
    assert.match((await get(deep)).error_message, /nested/);
    assert.equal((await db.query("SELECT 1 FROM execution_runs WHERE root_run_id = $1", [deep])).rows.length, FLOW_LIMITS.maxDepth);
  });

  it("limits how many child runs one run can start", async () => {
    workflows.set(wf(1), graph({ kind: "subworkflow", config: { workflowId: wf(2) } }));
    const id = await start(wf(1));
    await db.query(
      `INSERT INTO execution_runs (user_id, organization_id, workspace_id, source_type, source_id, status, root_run_id)
       SELECT $1, $2, $3, 'workflow', $4, 'completed', $5 FROM generate_series(1, $6)`,
      [USER, ORG, WORKSPACE, wf(9), id, FLOW_LIMITS.maxChildRuns],
    );
    await drain();
    assert.match((await get(id)).error_message, /child runs at most/);
  });

  it("retries a failed child up to its limit, then fails the parent with the child's reason", async () => {
    workflows.set(wf(2), graph({ kind: "fail" }));
    workflows.set(wf(1), graph({ kind: "subworkflow", config: { workflowId: wf(2), retries: 1 } }));
    failures = 1;
    const recovered = await start(wf(1));
    await drain();
    assert.equal((await get(recovered)).status, "completed");
    assert.deepEqual((await childrenOf(recovered)).map((child) => child.status).sort(), ["completed", "failed"]);

    failures = 5;
    const failed = await start(wf(1));
    await drain();
    assert.equal((await get(failed)).status, "failed");
    assert.match((await get(failed)).error_message, /Sub-workflow failed: boom/);
    assert.equal((await childrenOf(failed)).length, 2);
  });

  it("starts a fresh child when the whole run is retried", async () => {
    workflows.set(wf(2), graph({ kind: "fail" }));
    workflows.set(wf(1), graph({ kind: "subworkflow", config: { workflowId: wf(2) } }));
    failures = 1;
    const id = await start(wf(1), {}, 2);
    await drain();
    // The first attempt failed with its child and was queued again.
    queue.push(id);
    await drain();
    assert.equal((await get(id)).status, "completed");
    assert.equal((await childrenOf(id)).length, 2);
  });

  it("cancels everything below a cancelled run, and fails a parent whose child was cancelled", async () => {
    workflows.set(wf(2), graph({ kind: "delay", config: { seconds: 3600 } }));
    workflows.set(wf(3), graph({ kind: "subworkflow", config: { workflowId: wf(2) } }));
    workflows.set(wf(1), graph({ kind: "subworkflow", config: { workflowId: wf(3) } }));
    const id = await start(wf(1));
    await drain();
    await db.query("UPDATE execution_runs SET status = 'cancelled' WHERE id = $1", [id]);
    await drain();
    assert.deepEqual((await db.query("SELECT DISTINCT status FROM execution_runs")).rows, [{ status: "cancelled" }]);

    const parent = await start(wf(3));
    await drain();
    await db.query("UPDATE execution_runs SET status = 'cancelled' WHERE parent_run_id = $1", [parent]);
    await drain();
    assert.match((await get(parent)).error_message, /Sub-workflow cancelled/);
  });

  it("cancels the child of a parent that a parallel branch has failed", async () => {
    workflows.set(wf(2), graph({ kind: "delay", config: { seconds: 3600 } }));
    const parallel = graph({ kind: "subworkflow", config: { workflowId: wf(2) } });
    parallel.nodes.push({ id: "bad", data: { kind: "fail" } });
    parallel.edges.push({ id: "a", source: "n0", target: "bad" });
    workflows.set(wf(1), parallel);
    failures = 1;
    const id = await start(wf(1));
    await drain();
    assert.equal((await get(id)).status, "failed");
    assert.equal((await childrenOf(id))[0].status, "cancelled");
  });
});
