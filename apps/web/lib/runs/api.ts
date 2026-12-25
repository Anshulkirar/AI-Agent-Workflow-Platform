import { tenantHeaders } from "@/lib/organizations/tenant";
import type { Run, RunLog, RunLogLevel, RunSource, RunStatus, RunStep, RunTrigger, StepKind, StepStatus } from "./types";

export class RunsApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/v1/runs${path}`, {
      credentials: "include",
      cache: "no-store",
      ...init,
      headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...tenantHeaders(), ...init?.headers },
    });
  } catch {
    throw new RunsApiError("Could not reach the server. Check your connection.", 0);
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new RunsApiError(body?.error?.message ?? `Request failed (${response.status}).`, response.status);
  }
  return response.json() as Promise<T>;
}

type ServerStatus = "queued" | "running" | "waiting" | "waiting_approval" | "completed" | "failed" | "cancelled";

type ServerLog = {
  id: number;
  atMs: number;
  level: RunLogLevel;
  message: string;
  stepId?: string;
  usage?: { model?: string; inputTokens?: number; outputTokens?: number };
};

type ServerRun = {
  id: string;
  userId: string;
  source: RunSource;
  status: ServerStatus;
  trigger: RunTrigger;
  input: unknown;
  output: unknown;
  error?: { code: string | null; message: string | null };
  queuedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  usage?: { model?: string };
  citations?: Run["citations"];
  rerunOf?: string;
  parentRunId?: string;
  logs?: ServerLog[];
};

/** A workflow node or an agent's tool call. */
type ServerNode = {
  node_id: string;
  node_kind: StepKind;
  status: "pending" | "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "skipped";
  input: unknown;
  output: unknown;
  error_message: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};

const runStatus: Record<ServerStatus, RunStatus> = {
  queued: "queued",
  running: "running",
  waiting: "waiting",
  waiting_approval: "waiting",
  completed: "success",
  failed: "failed",
  cancelled: "cancelled",
};

const stepStatus: Record<ServerNode["status"], StepStatus> = {
  pending: "pending",
  queued: "pending",
  running: "running",
  waiting: "pending",
  completed: "success",
  failed: "failed",
  cancelled: "skipped",
  skipped: "skipped",
};

const text = (value: unknown) =>
  value === null || value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value, null, 2);

/** An agent's steps are its model calls (from the log) and its tool calls (node rows). */
function toSteps(run: ServerRun, nodes: ServerNode[]): RunStep[] {
  const startedAt = run.startedAt ? new Date(run.startedAt).getTime() : null;
  const offset = (iso: string | null) => (iso && startedAt ? Math.max(0, new Date(iso).getTime() - startedAt) : 0);
  const logs = run.logs ?? [];
  let calls = 0;

  const modelCalls = logs.flatMap((log, index): RunStep[] => {
    if (log.stepId !== "llm" || !log.usage) return [];
    // The call began with the entry logged before its result.
    const startMs = logs[index - 1]?.atMs ?? 0;
    return [
      {
        id: `llm-${log.id}`,
        name: `Model call ${++calls}`,
        kind: "llm",
        status: "success",
        startMs,
        durationMs: Math.max(0, log.atMs - startMs),
        tokens: (log.usage.inputTokens ?? 0) + (log.usage.outputTokens ?? 0),
        input: log.usage.model ?? "",
        output: log.message,
      },
    ];
  });

  const retrievals = logs.flatMap((log, index): RunStep[] => {
    if (log.stepId !== "retrieval") return [];
    const startMs = logs[index - 1]?.atMs ?? 0;
    const results = (log.usage as { results?: { sourceName: string; chunkIndex: number; score: number }[] } | undefined)?.results ?? [];
    return [
      {
        id: `retrieval-${log.id}`,
        name: "Knowledge retrieval",
        kind: "system",
        status: "success",
        startMs,
        durationMs: Math.max(0, log.atMs - startMs),
        tokens: 0,
        input: log.message,
        output: results.map((item) => `${item.sourceName} · chunk ${item.chunkIndex + 1} · score ${item.score.toFixed(2)}`).join("\n"),
      },
    ];
  });

  const nodeSteps = nodes.map((node): RunStep => {
    const startMs = offset(node.startedAt ?? node.createdAt);
    return {
      id: node.node_id,
      // Tool calls are saved as "tool-<number>:<name>".
      name: node.node_id.split(":").slice(1).join(":") || node.node_id,
      kind: node.node_kind,
      status: stepStatus[node.status],
      startMs,
      durationMs: node.completedAt ? Math.max(0, offset(node.completedAt) - startMs) : 0,
      tokens: 0,
      input: text(node.input),
      output: text(node.output),
      ...(node.error_message ? { error: node.error_message } : {}),
    };
  });

  const steps = [...retrievals, ...modelCalls, ...nodeSteps].sort((a, b) => a.startMs - b.startMs);

  // What is happening right now has no record of its own yet.
  const active = run.status === "queued" || run.status === "running";
  if (run.source.type === "agent" && !steps.some((step) => step.status === "running")) {
    const failed = run.status === "failed" && !steps.some((step) => step.status === "failed");
    if (active || failed) {
      const startMs = logs.at(-1)?.atMs ?? 0;
      steps.push({
        id: "pending-model-call",
        name: run.status === "queued" ? "Waiting for a worker" : failed ? "Execution" : "Waiting for the model",
        kind: "system",
        status: failed ? "failed" : run.status === "queued" ? "pending" : "running",
        startMs,
        durationMs: failed ? Math.max(0, run.durationMs - startMs) : 0,
        tokens: 0,
        input: "",
        output: "",
        ...(failed && run.error?.message ? { error: run.error.message } : {}),
      });
    }
  }
  return steps;
}

function toRun(run: ServerRun, nodes: ServerNode[] = []): Run {
  const steps = toSteps(run, nodes);
  const logs: RunLog[] = (run.logs ?? []).map(({ id, atMs, level, message, stepId }) => ({
    id,
    atMs,
    level,
    message,
    ...(stepId === "llm" || stepId === "retrieval" ? { stepId: `${stepId}-${id}` } : stepId ? { stepId } : {}),
  }));
  const error = run.status === "cancelled" ? "Cancelled" : (run.error?.message ?? undefined);
  return {
    id: run.id,
    userId: run.userId,
    source: run.source,
    status: runStatus[run.status],
    trigger: run.trigger,
    model: run.usage?.model ?? "",
    input: text(run.input),
    output: run.output === null || run.output === undefined ? null : text(run.output),
    // A queued or running run may still carry the error of an earlier attempt.
    ...(run.status === "failed" || run.status === "cancelled" ? { error } : {}),
    queuedAt: run.queuedAt,
    startedAt: run.startedAt ?? run.queuedAt,
    completedAt: run.completedAt,
    durationMs: run.durationMs,
    promptTokens: run.promptTokens,
    completionTokens: run.completionTokens,
    steps,
    logs,
    ...(run.citations?.length ? { citations: run.citations } : {}),
    ...(run.rerunOf ? { rerunOf: run.rerunOf } : {}),
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
  };
}

export const runsApi = {
  list: async () => (await request<ServerRun[]>("?limit=100")).map((run) => toRun(run)),
  async get(id: string) {
    const [run, nodes] = await Promise.all([
      request<ServerRun>(`/${encodeURIComponent(id)}`),
      request<ServerNode[]>(`/${encodeURIComponent(id)}/nodes`),
    ]);
    return toRun(run, nodes);
  },
  create: async (body: { sourceType: "agent" | "workflow"; sourceId: string; input: string }) =>
    toRun(await request<ServerRun>("", { method: "POST", body: JSON.stringify({ ...body, trigger: "manual" }) })),
  cancel: async (id: string) => toRun(await request<ServerRun>(`/${id}/cancel`, { method: "POST" })),
  retry: async (id: string) => toRun(await request<ServerRun>(`/${id}/retry`, { method: "POST", body: "{}" })),
};
