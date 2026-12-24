/*
 * The workflow engine: orders the graph, follows branches and passes data between nodes. It touches
 * no database or network itself; the worker supplies those, and tests supply fakes.
 */

export type WorkflowNode = {
  id: string;
  data: {
    kind: string;
    label?: string;
    toolId?: string;
    config?: Record<string, unknown>;
  };
};
export type WorkflowEdge = {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  label?: string;
};
export type WorkflowGraph = { nodes: WorkflowNode[]; edges: WorkflowEdge[] };

/** Layers of node ids: a layer's nodes depend only on earlier layers, so they can run together. */
export type ExecutionPlan = { layers: string[][]; predecessors: Map<string, string[]> };

/** Checks the whole graph before anything runs, so that a broken one has no side effects. */
export function createExecutionPlan(graph: WorkflowGraph): ExecutionPlan {
  const ids = new Set(graph.nodes.map((node) => node.id));
  if (ids.size !== graph.nodes.length) throw new Error("Workflow node ids must be unique.");
  const predecessors = new Map<string, string[]>(graph.nodes.map((node) => [node.id, []]));
  for (const edge of graph.edges) {
    if (!ids.has(edge.source) || !ids.has(edge.target)) throw new Error("Workflow edge references an unknown node.");
    predecessors.get(edge.target)!.push(edge.source);
  }

  const remaining = new Set(ids);
  const completed = new Set<string>();
  const layers: string[][] = [];
  while (remaining.size) {
    const layer = [...remaining].filter((id) => predecessors.get(id)!.every((parent) => completed.has(parent)));
    if (!layer.length) throw new Error("Workflow dependency cycle detected.");
    layers.push(layer);
    for (const id of layer) {
      remaining.delete(id);
      completed.add(id);
    }
  }
  return { layers, predecessors };
}

/** Whether an edge is taken: an edge without a true/false handle always is. */
export function branchEnabled(edge: WorkflowEdge, sourceOutput: unknown) {
  const branch = (edge.sourceHandle ?? edge.label)?.toLowerCase();
  if (!branch) return true;
  const condition = typeof sourceOutput === "object" && sourceOutput !== null
    ? Boolean((sourceOutput as { condition?: unknown }).condition)
    : Boolean(sourceOutput);
  if (["true", "yes", "1", "true_branch"].includes(branch)) return condition;
  if (["false", "no", "0", "false_branch"].includes(branch)) return !condition;
  return true;
}

export function mergeNodeInput(nodeId: string, edges: WorkflowEdge[], outputs: Map<string, unknown>, runInput: unknown) {
  const parents = edges.filter((edge) => edge.target === nodeId).map((edge) => outputs.get(edge.source));
  if (!parents.length) return runInput ?? {};
  if (parents.length === 1) return parents[0] ?? {};
  return { inputs: parents };
}

/** The node kinds that need nothing outside the graph. */
export function executeLocalNode(node: WorkflowNode, input: unknown): { output: unknown } | null {
  const { kind, config } = node.data;
  if (kind === "input" || kind === "output") return { output: input ?? {} };
  if (kind === "transform") {
    const expression = String(config?.expression ?? "");
    return { output: expression ? { result: expression.replace(/\{\{input\}\}/g, JSON.stringify(input)) } : (input ?? {}) };
  }
  if (kind === "condition") {
    const field = String(config?.field ?? "");
    const equals = String(config?.equals ?? "");
    const value = typeof input === "object" && input !== null ? (input as Record<string, unknown>)[field] : input;
    return { output: { condition: equals === "" ? Boolean(value) : String(value) === equals } };
  }
  return null;
}

export type NodeState = "running" | "completed" | "failed" | "skipped";

export type EngineHooks = {
  /** Throws to stop the run, for example when it was cancelled. */
  beforeLayer: () => Promise<void>;
  saveNode: (node: WorkflowNode, status: NodeState, input: unknown, output: unknown, error: string | null, attempt: number) => Promise<void>;
  runNode: (node: WorkflowNode, input: unknown, timeoutMs: number) => Promise<unknown>;
};

/** Runs the graph and returns the output node's value, or every value when there is no output node. */
export async function runGraph(graph: WorkflowGraph, input: unknown, timeoutMs: number, hooks: EngineHooks): Promise<unknown> {
  const { layers, predecessors } = createExecutionPlan(graph);
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const outputs = new Map<string, unknown>([["__input", input ?? {}]]);
  const deadline = Date.now() + timeoutMs;
  const skipped = new Set<string>();

  for (const layer of layers) {
    if (Date.now() >= deadline) throw new Error("Workflow execution timed out");
    await hooks.beforeLayer();
    await Promise.all(layer.map(async (nodeId) => {
      const node = nodeById.get(nodeId)!;
      // A skipped parent passes nothing on. Paths that split at a condition can still join again,
      // so the node runs if some parent ran and every parent that ran leads here.
      const parents = predecessors.get(nodeId)!;
      const ran = parents.filter((sourceId) => !skipped.has(sourceId));
      const enabled = !parents.length || (ran.length > 0 && ran.every((sourceId) =>
        graph.edges
          .filter((edge) => edge.target === nodeId && edge.source === sourceId)
          .some((edge) => branchEnabled(edge, outputs.get(sourceId))),
      ));
      if (!enabled) {
        skipped.add(nodeId);
        await hooks.saveNode(node, "skipped", input, null, null, 0);
        return;
      }
      const nodeInput = mergeNodeInput(nodeId, graph.edges.filter((edge) => !skipped.has(edge.source)), outputs, input);
      await hooks.saveNode(node, "running", nodeInput, null, null, 0);
      try {
        const output = await hooks.runNode(node, nodeInput, Math.max(100, deadline - Date.now()));
        outputs.set(nodeId, output);
        await hooks.saveNode(node, "completed", nodeInput, output, null, 1);
      } catch (error) {
        await hooks.saveNode(node, "failed", nodeInput, null, error instanceof Error ? error.message : "Node execution failed", 1);
        throw error;
      }
    }));
  }

  const outputNode = [...graph.nodes].reverse().find((node) => node.data.kind === "output" && !skipped.has(node.id));
  return (outputNode ? outputs.get(outputNode.id) : Object.fromEntries(outputs)) ?? {};
}
