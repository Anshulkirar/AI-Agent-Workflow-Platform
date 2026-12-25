import { tenantHeaders } from "@/lib/organizations/tenant";

export type AgentVersion = {
  id: string;
  version: number;
  user_id: string;
  instructions: string;
  tools: string[];
  knowledge: string[];
  settings: Record<string, unknown> | null;
  workflow: { nodes: { id: string; data: { kind: string; label: string; toolId?: string; config?: unknown } }[]; edges: { source: string; target: string }[] } | null;
  changelog: string | null;
  created_at: string;
  current_version: number;
};

export type Check = "contains" | "not_contains" | "equals" | "none";
export type TestCase = { id?: string; name: string; input: string; check: Check; expected: string };
export type Dataset = { id: string; name: string; cases: TestCase[]; updatedAt: string };
export type Evaluation = {
  id: string;
  datasetId: string | null;
  datasetName: string;
  version: number;
  allowTools: boolean;
  createdAt: string;
  total: number;
  pending: number;
  passed: number;
  failed: number;
  errors: number;
  passRate: number | null;
  avgDurationMs: number | null;
  promptTokens: number;
  completionTokens: number;
};
export type EvaluationResult = {
  caseId: string;
  case: TestCase;
  runId: string | null;
  status: "pending" | "passed" | "failed" | "completed" | "error";
  output: string | null;
  error: string | null;
  durationMs: number | null;
};
export type EvaluationDetail = Evaluation & { results: EvaluationResult[] };
export type AuditEvent = { id: number; actorId: string; action: string; details: Record<string, unknown>; createdAt: string };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/v1/agents/${path}`, {
    credentials: "include",
    ...init,
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...tenantHeaders() },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string; details?: { message: string }[] } } | null;
    throw new Error(body?.error?.details?.[0]?.message ?? body?.error?.message ?? `Request failed (${response.status}).`);
  }
  return response.status === 204 ? (undefined as T) : (response.json() as Promise<T>);
}

const send = (method: string, body?: unknown): RequestInit => ({ method, ...(body !== undefined && { body: JSON.stringify(body) }) });

export const historyApi = {
  versions: (id: string) => request<AgentVersion[]>(`${id}/versions`),
  rollback: (id: string, version: number, expectedCurrentVersion: number, reason: string) =>
    request(`${id}/versions/${version}/rollback`, send("POST", { expectedCurrentVersion, ...(reason && { reason }) })),
  audit: (id: string) => request<AuditEvent[]>(`${id}/audit`),
  datasets: (id: string) => request<Dataset[]>(`${id}/datasets`),
  saveDataset: (id: string, dataset: { name: string; cases: TestCase[] }, datasetId?: string) =>
    request<Dataset>(`${id}/datasets${datasetId ? `/${datasetId}` : ""}`, send(datasetId ? "PUT" : "POST", dataset)),
  removeDataset: (id: string, datasetId: string) => request<void>(`${id}/datasets/${datasetId}`, send("DELETE")),
  evaluations: (id: string) => request<Evaluation[]>(`${id}/evaluations`),
  evaluation: (id: string, evaluationId: string) => request<EvaluationDetail>(`${id}/evaluations/${evaluationId}`),
  evaluate: (id: string, input: { datasetId: string; version: number; allowTools: boolean }) =>
    request<EvaluationDetail>(`${id}/evaluations`, send("POST", input)),
};

export type DiffLine = { type: "same" | "added" | "removed"; text: string };

/** A line diff by longest common subsequence. Very long prompts are shown as replaced. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > 1_000_000) {
    return [...a.map((text) => ({ type: "removed" as const, text })), ...b.map((text) => ({ type: "added" as const, text }))];
  }
  const common = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ type: "same", text: a[i++]! });
      j++;
    } else if (j >= b.length || (i < a.length && common[i + 1]![j]! >= common[i]![j + 1]!)) lines.push({ type: "removed", text: a[i++]! });
    else lines.push({ type: "added", text: b[j++]! });
  }
  return lines;
}

// Key order differs after a round trip through the database.
const stable = (value: unknown): string =>
  Array.isArray(value) ? `[${value.map(stable).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${key}:${stable(item)}`).join(",")}}`
      : JSON.stringify(value ?? null);

export type Change = { label: string; before: string; after: string };

const shown = (value: unknown) => (value === undefined || value === null || value === "" ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value));

/** Everything but the instructions, which get a line diff. */
export function configChanges(from: AgentVersion, to: AgentVersion, nameOf: (reference: string) => string): Change[] {
  const changes: Change[] = [];
  const settings = new Set([...Object.keys(from.settings ?? {}), ...Object.keys(to.settings ?? {})]);
  for (const key of settings) {
    const before = from.settings?.[key];
    const after = to.settings?.[key];
    if (stable(before) !== stable(after)) changes.push({ label: `Setting · ${key}`, before: shown(before), after: shown(after) });
  }
  for (const [label, key] of [["Tools", "tools"], ["Knowledge", "knowledge"]] as const) {
    const removed = from[key].filter((item) => !to[key].includes(item));
    const added = to[key].filter((item) => !from[key].includes(item));
    if (removed.length || added.length) changes.push({ label, before: removed.map(nameOf).join(", ") || "—", after: added.map(nameOf).join(", ") || "—" });
  }
  const nodes = (version: AgentVersion) => new Map((version.workflow?.nodes ?? []).map((node) => [node.id, node.data]));
  const old = nodes(from);
  const next = nodes(to);
  for (const id of new Set([...old.keys(), ...next.keys()])) {
    const before = old.get(id);
    const after = next.get(id);
    const content = (data: typeof before) => data && stable({ kind: data.kind, label: data.label, toolId: data.toolId, config: data.config });
    if (content(before) !== content(after)) {
      changes.push({ label: `Workflow node · ${(after ?? before)!.label}`, before: before ? shown(before.config) : "not present", after: after ? shown(after.config) : "removed" });
    }
  }
  const edges = (version: AgentVersion) => (version.workflow?.edges ?? []).map((edge) => `${edge.source}→${edge.target}`).sort().join(", ");
  if (edges(from) !== edges(to)) changes.push({ label: "Workflow connections", before: edges(from) || "—", after: edges(to) || "—" });
  return changes;
}
