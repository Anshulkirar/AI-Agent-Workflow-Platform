import { APPROVER_ROLES, FLOW_LIMITS, LOOP_MODES } from "@agentflow/types";
import { z } from "zod";

export const workflowStatusSchema = z.enum([
  "active",
  "paused",
  "draft",
  "archived",
]);
export const triggerSchema = z
  .object({
    type: z.enum(["manual", "schedule", "webhook", "event"]),
    schedule: z.string().trim().max(200).optional(),
    event: z.string().trim().max(200).optional(),
  })
  .superRefine((trigger, ctx) => {
    if (trigger.type === "schedule" && !trigger.schedule)
      ctx.addIssue({
        code: "custom",
        path: ["schedule"],
        message: "Schedule is required for scheduled workflows.",
      });
    if (trigger.type === "event" && !trigger.event)
      ctx.addIssue({
        code: "custom",
        path: ["event"],
        message: "Event is required for event workflows.",
      });
  });

export const settingsSchema = z
  .object({
    model: z.string().trim().min(1).max(100).default("gpt-4o-mini"),
    temperature: z.number().min(0).max(2).default(0.7),
    maxTokens: z.number().int().min(1).max(100000).default(2048),
    topP: z.number().min(0).max(1).default(1),
    streaming: z.boolean().default(true),
    memory: z.boolean().default(false),
    responseFormat: z.enum(["text", "markdown", "json"]).default("text"),
  })
  .default({
    model: "gpt-4o-mini",
    temperature: 0.7,
    maxTokens: 2048,
    topP: 1,
    streaming: true,
    memory: false,
    responseFormat: "text",
  });

const nodeSchema = z.object({
  id: z.string().trim().min(1).max(100),
  position: z.object({ x: z.number().finite(), y: z.number().finite() }),
  data: z.object({
    kind: z.enum([
      "input",
      "llm",
      "agent",
      "tool",
      "condition",
      "transform",
      "approval",
      "delay",
      "loop",
      "subworkflow",
      "output",
    ]),
    label: z.string().trim().min(1).max(200),
    toolId: z.string().trim().max(200).optional(),
    config: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .default({}),
  }),
});
const edgeSchema = z.object({
  id: z.string().trim().min(1).max(100),
  source: z.string().trim().min(1).max(100),
  target: z.string().trim().min(1).max(100),
  sourceHandle: z.string().max(100).nullable().optional(),
  label: z.string().max(200).optional(),
});
/** What is wrong with a delay, sub-workflow or loop node's settings, if anything. */
function flowNodeProblem(kind: string, config: Record<string, string | number | boolean>) {
  const whole = (value: unknown, min: number, max: number) => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
  const optional = (name: string, min: number, max: number) =>
    config[name] !== undefined && !whole(config[name], min, max) ? `needs ${name} between ${min} and ${max}` : null;
  if (kind === "delay") {
    return whole(config.seconds, 1, FLOW_LIMITS.maxDelaySeconds) ? null : `needs a delay between 1 and ${FLOW_LIMITS.maxDelaySeconds} seconds`;
  }
  if (kind !== "loop" && kind !== "subworkflow") return null;
  if (!z.uuid().safeParse(config.workflowId).success) return "needs a workflow to run";
  if (kind === "loop" && config.mode !== undefined && !LOOP_MODES.includes(config.mode as never)) return "has an unknown loop mode";
  return optional("retries", 0, FLOW_LIMITS.maxRetries)
    ?? (kind === "loop" ? optional("maxIterations", 1, FLOW_LIMITS.maxIterations) ?? optional("times", 1, FLOW_LIMITS.maxIterations) : null);
}

export const graphSchema = z
  .object({
    nodes: z.array(nodeSchema).max(FLOW_LIMITS.maxNodes),
    edges: z.array(edgeSchema).max(1000),
  })
  .superRefine((graph, ctx) => {
    const ids = graph.nodes.map((node) => node.id);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({
        code: "custom",
        path: ["nodes"],
        message: "Node ids must be unique.",
      });
    const nodeIds = new Set(ids);
    for (const edge of graph.edges) {
      if (!nodeIds.has(edge.source))
        ctx.addIssue({
          code: "custom",
          path: ["edges"],
          message: `Edge references unknown source "${edge.source}".`,
        });
      if (!nodeIds.has(edge.target))
        ctx.addIssue({
          code: "custom",
          path: ["edges"],
          message: `Edge references unknown target "${edge.target}".`,
        });
    }
    if (graph.nodes.length === 0) return;
    const adjacency = new Map(graph.nodes.map((node) => [node.id, [] as string[]]));
    for (const edge of graph.edges) adjacency.get(edge.source)?.push(edge.target);
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (id: string): boolean => {
      if (visiting.has(id)) return true;
      if (visited.has(id)) return false;
      visiting.add(id);
      for (const next of adjacency.get(id) ?? []) if (visit(next)) return true;
      visiting.delete(id);
      visited.add(id);
      return false;
    };
    if (graph.nodes.some((node) => visit(node.id)))
      ctx.addIssue({ code: "custom", path: ["edges"], message: "Workflow graph must not contain cycles." });

    for (const node of graph.nodes) {
      if (node.data.kind === "tool" && !node.data.toolId)
        ctx.addIssue({ code: "custom", path: ["nodes"], message: `Tool node "${node.id}" requires toolId.` });
      if (node.data.kind === "approval") {
        const { approverRole, timeoutHours } = node.data.config;
        if (approverRole !== undefined && !APPROVER_ROLES.includes(approverRole as never))
          ctx.addIssue({ code: "custom", path: ["nodes"], message: `Approval node "${node.id}" has an unknown approver role.` });
        if (timeoutHours !== undefined && !(typeof timeoutHours === "number" && timeoutHours > 0 && timeoutHours <= 720))
          ctx.addIssue({ code: "custom", path: ["nodes"], message: `Approval node "${node.id}" needs a timeout between 0 and 720 hours.` });
      }
      const problem = flowNodeProblem(node.data.kind, node.data.config);
      if (problem) ctx.addIssue({ code: "custom", path: ["nodes"], message: `Node "${node.id}" ${problem}.` });
      if (node.data.kind === "agent" && !node.data.config.agentId)
        ctx.addIssue({ code: "custom", path: ["nodes"], message: `Agent node "${node.id}" requires agentId.` });
    }
    const kinds = graph.nodes
      .filter((node) => ["input", "output"].includes(node.data.kind))
      .map((node) => node.data.kind);
    if (!kinds.includes("input") || !kinds.includes("output"))
      ctx.addIssue({
        code: "custom",
        path: ["nodes"],
        message:
          "A workflow with nodes must contain at least one input and one output node.",
      });
  });

export const workflowInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).default(""),
  icon: z
    .enum([
      "bot",
      "search",
      "code",
      "chart",
      "pen",
      "headset",
      "mail",
      "globe",
      "brain",
      "sparkles",
      "file",
      "users",
    ])
    .default("sparkles"),
  color: z
    .enum([
      "violet",
      "blue",
      "sky",
      "emerald",
      "amber",
      "orange",
      "rose",
      "pink",
    ])
    .default("violet"),
  status: workflowStatusSchema.default("draft"),
  trigger: triggerSchema.default({ type: "manual" }),
  tags: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
  graph: graphSchema.default({ nodes: [], edges: [] }),
  settings: settingsSchema,
});
export const workflowPatchSchema = workflowInputSchema.partial();
export const workflowUpdateSchema = workflowInputSchema;
export const createVersionSchema = z.object({
  graph: graphSchema,
  settings: settingsSchema.optional(),
  changelog: z.string().trim().max(2000).optional(),
});
