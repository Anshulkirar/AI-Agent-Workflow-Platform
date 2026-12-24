import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { branchEnabled, createExecutionPlan, executeLocalNode, runGraph, type WorkflowGraph, type WorkflowNode } from "../src/workflow-engine.js";

const node = (id: string, kind = "transform", config?: Record<string, unknown>): WorkflowNode => ({ id, data: { kind, config } });
const edge = (source: string, target: string, sourceHandle?: string) => ({ id: `${source}-${target}`, source, target, sourceHandle });
const graph = (ids: string[], edges: ReturnType<typeof edge>[]): WorkflowGraph => ({ nodes: ids.map((id) => node(id)), edges });

/** Runs a graph with the local node kinds, recording what happened. */
async function run(workflow: WorkflowGraph, input: unknown, fail?: string) {
  const events: string[] = [];
  const output = await runGraph(workflow, input, 10_000, {
    beforeLayer: async () => {},
    saveNode: async ({ id }, status) => void events.push(`${id}:${status}`),
    runNode: async (current, value) => {
      if (current.id === fail) throw new Error("boom");
      return executeLocalNode(current, value)!.output;
    },
  }).catch((error: Error) => error);
  return { output, events };
}

describe("execution plan", () => {
  it("orders dependencies and groups independent nodes", () => {
    const plan = createExecutionPlan(graph(["a", "b", "c", "d"], [edge("a", "b"), edge("a", "c"), edge("b", "d"), edge("c", "d")]));
    assert.deepEqual(plan.layers, [["a"], ["b", "c"], ["d"]]);
    assert.deepEqual(plan.predecessors.get("d"), ["b", "c"]);
  });

  it("rejects cycles, duplicate ids and unknown nodes", () => {
    assert.throws(() => createExecutionPlan(graph(["a", "b"], [edge("a", "b"), edge("b", "a")])), /cycle/);
    assert.throws(() => createExecutionPlan(graph(["a", "a"], [])), /unique/);
    assert.throws(() => createExecutionPlan(graph(["a"], [edge("a", "missing")])), /unknown node/);
  });

  it("runs nothing when the graph is broken further down", async () => {
    const { output, events } = await run(graph(["a", "b", "c"], [edge("a", "b"), edge("b", "c"), edge("c", "b")]), {});
    assert.match((output as Error).message, /cycle/);
    assert.deepEqual(events, []);
  });
});

describe("running a graph", () => {
  it("takes only the matching branch and returns the output node's value", async () => {
    const workflow: WorkflowGraph = {
      nodes: [node("if", "condition", { field: "plan", equals: "pro" }), node("yes"), node("no"), node("out", "output")],
      edges: [edge("if", "yes", "true"), edge("if", "no", "false"), edge("yes", "out")],
    };
    const { output, events } = await run(workflow, { plan: "pro" });
    assert.deepEqual(output, { condition: true });
    assert.ok(events.includes("yes:completed") && events.includes("no:skipped"));
  });

  const branching: WorkflowGraph = {
    nodes: [
      node("if", "condition", { field: "go" }),
      node("a"), node("after-a"), node("b"),
      node("join", "output"),
    ],
    edges: [edge("if", "a", "true"), edge("a", "after-a"), edge("if", "b", "false"), edge("after-a", "join"), edge("b", "join")],
  };

  it("skips everything after a skipped step, and joins on the path that ran", async () => {
    const { output, events } = await run(branching, { go: false });
    assert.ok(events.includes("a:skipped") && events.includes("after-a:skipped"));
    assert.ok(!events.includes("after-a:running"));
    // Only the path that ran feeds the join, with no empty slot for the other.
    assert.deepEqual(output, { condition: false });
  });

  it("returns the output of the branch taken when each branch has its own output", async () => {
    const workflow: WorkflowGraph = {
      nodes: [node("if", "condition", { field: "go" }), node("yes", "output"), node("no", "output")],
      edges: [edge("if", "yes", "true"), edge("if", "no", "false")],
    };
    assert.deepEqual((await run(workflow, { go: true })).output, { condition: true });
  });

  it("merges several parents and fills a transform's expression", async () => {
    const workflow: WorkflowGraph = {
      nodes: [node("a", "input"), node("b", "transform", { expression: "got {{input}}" }), node("out", "output")],
      edges: [edge("a", "b"), edge("a", "out"), edge("b", "out")],
    };
    assert.deepEqual((await run(workflow, 1)).output, { inputs: [1, { result: "got 1" }] });
  });

  it("records a failed node and stops", async () => {
    const { output, events } = await run(graph(["a", "b"], [edge("a", "b")]), {}, "a");
    assert.equal((output as Error).message, "boom");
    assert.deepEqual(events, ["a:running", "a:failed"]);
  });

  it("reads true/false handles in their spellings", () => {
    for (const handle of ["true", "YES", "1", "true_branch"]) assert.equal(branchEnabled(edge("a", "b", handle), { condition: true }), true);
    for (const handle of ["false", "no", "0", "false_branch"]) assert.equal(branchEnabled(edge("a", "b", handle), { condition: true }), false);
    assert.equal(branchEnabled(edge("a", "b"), false), true);
  });
});
