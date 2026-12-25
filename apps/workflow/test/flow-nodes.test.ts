import { describe, expect, it } from "vitest";
import { graphSchema } from "../src/modules/workflows/workflows.schemas.js";

const TARGET = "00000000-0000-4000-8000-000000000002";
const graph = (kind: string, config: Record<string, string | number> = {}) => ({
  nodes: ["input", kind, "output"].map((nodeKind, index) => ({
    id: `n${index}`,
    position: { x: 0, y: 0 },
    data: { kind: nodeKind, label: nodeKind, config: index === 1 ? config : {} },
  })),
  edges: [{ id: "a", source: "n0", target: "n1" }, { id: "b", source: "n1", target: "n2" }],
});
const valid = (kind: string, config?: Record<string, string | number>) => graphSchema.safeParse(graph(kind, config)).success;

describe("delay, sub-workflow and loop node settings", () => {
  it("accepts complete settings", () => {
    expect(valid("delay", { seconds: 60 })).toBe(true);
    expect(valid("subworkflow", { workflowId: TARGET, retries: 2 })).toBe(true);
    expect(valid("loop", { workflowId: TARGET, mode: "until", maxIterations: 100 })).toBe(true);
  });

  it("rejects missing or unbounded settings", () => {
    expect(valid("delay")).toBe(false);
    expect(valid("delay", { seconds: 8 * 24 * 3600 })).toBe(false);
    expect(valid("subworkflow")).toBe(false);
    expect(valid("loop", { workflowId: TARGET, maxIterations: 101 })).toBe(false);
    expect(valid("loop", { workflowId: TARGET, mode: "forever" })).toBe(false);
    expect(valid("subworkflow", { workflowId: TARGET, retries: 6 })).toBe(false);
  });
});
