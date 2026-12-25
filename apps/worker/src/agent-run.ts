import { internalHeaders } from "@agentflow/tenancy";
import type { TenantScope } from "@agentflow/types";
import type { KnowledgeClient, Passage, Retrieval } from "./knowledge-client.js";
import type { LlmClient } from "./llm/client.js";
import { citationInstructions, citationsFor, withPassages } from "./rag.js";
import type { LlmCharge } from "./llm-billing.js";
import { CreditsExhaustedError } from "./metering.js";
import { providerForModel, supportsTemperature } from "./llm/models.js";
import { LlmError, type LlmMessage, type LlmResponse, type LlmTool, type LlmToolCall, type LlmToolResult } from "./llm/types.js";
import type { AgentTool, RunContext, ToolsClient } from "./tools-client.js";

export type AgentDefinition = {
  id: string;
  version: number;
  instructions: string;
  tools: string[];
  /** Ids of the knowledge sources linked in the agent's settings. */
  knowledge?: string[];
  settings: { model?: string; temperature?: number; maxTokens?: number; retrievalTopK?: number } | null;
  /** Set on the run, not the agent: the model is offered no tools at all. */
  toolsDisabled?: boolean;
};

export type ToolStep = {
  id: string;
  name: string;
  status: "running" | "completed" | "failed";
  input: unknown;
  output: unknown;
  error: string | null;
};

type Database = { query: (sql: string, values: unknown[]) => Promise<{ rows: unknown[] } | void> };

export type AgentRunDeps = {
  db: Database;
  llm: LlmClient;
  tools: ToolsClient;
  /** Retrieval from the agent's knowledge sources; without it the agent answers from the input alone. */
  knowledge?: { client: KnowledgeClient; topK: number };
  addLog: (runId: string, level: string, message: string) => Promise<void>;
  saveToolStep: (runId: string, step: ToolStep) => Promise<void>;
  /** Usage metering. Throwing stops the run. */
  beforeToolCall?: (runId: string, callNumber: number) => Promise<void>;
  /** Token billing. `assertCredits` throwing stops the run before the model is called. */
  billing?: {
    assertCredits: () => Promise<void>;
    record: (runId: string, stepId: string, call: { provider: string; model: string; inputTokens: number; outputTokens: number }) => Promise<LlmCharge | null>;
  };
  limits: { maxToolIterations: number; maxTotalTokens: number };
};

const MAX_RESULT_CHARS = 20_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The agent's current version snapshot, only if it lives in the run's workspace. */
export async function fetchAgentDefinition(agentServiceUrl: string, internalToken: string, agentId: string, scope: TenantScope, version?: number) {
  const response = await fetch(`${agentServiceUrl.replace(/\/$/, "")}/internal/agents/${agentId}/definition`, {
    method: "POST",
    headers: { "content-type": "application/json", ...internalHeaders(internalToken) },
    body: JSON.stringify({ organizationId: scope.organizationId, workspaceId: scope.workspaceId, ...(version && { version }) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 404) throw new LlmError("AGENT_NOT_FOUND", "Agent not found.", false);
  if (!response.ok) throw new Error(`Agent service returned ${response.status}`);
  return (await response.json()) as AgentDefinition;
}

/** Providers accept only [A-Za-z0-9_-]{1,64} as tool names, and need them unique. */
function nameTools(tools: AgentTool[]) {
  const byName = new Map<string, AgentTool>();
  for (const tool of tools) {
    const base = tool.name.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "tool";
    let name = base;
    for (let n = 2; byName.has(name); n++) name = `${base}_${n}`;
    byName.set(name, tool);
  }
  return byName;
}

const asText = (value: unknown) => {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[cut off: the result was ${text.length} characters]` : text;
};

/**
 * Asks the agent's model, runs the tools it requests, feeds the results back, and repeats until it
 * answers. The answer is the run's output.
 */
export async function runAgent(
  deps: AgentRunDeps,
  context: RunContext,
  agent: AgentDefinition,
  input: unknown,
  timeoutMs: number,
): Promise<string> {
  const { db, llm, addLog, limits } = deps;
  const { runId } = context;
  const model = agent.settings?.model ?? "gpt-4o-mini";
  const temperature = agent.settings?.temperature ?? 0.7;
  const maxTokens = agent.settings?.maxTokens ?? 2048;
  const provider = providerForModel(model);
  // One deadline for the whole loop, model and tool calls together.
  const signal = AbortSignal.timeout(timeoutMs);

  const references = agent.toolsDisabled ? [] : agent.tools;
  const listed = references.filter((reference) => UUID.test(reference));
  if (listed.length < references.length) {
    const unknown = references.filter((reference) => !UUID.test(reference)).join(", ");
    await addLog(runId, "warn", `These tools are not connected integrations and are unavailable: ${unknown}`);
  }
  const byName = nameTools(agent.toolsDisabled ? [] : await deps.tools.list(context, agent.id, listed));
  if (agent.toolsDisabled && agent.tools.length) await addLog(runId, "info", "Tools are turned off for this run.");
  const offered: LlmTool[] = [...byName].map(([name, tool]) => ({ name, description: tool.description, inputSchema: tool.inputSchema }));

  await addLog(runId, "info", `Calling ${provider} model ${model} (agent version ${agent.version}) with ${offered.length} tool(s)`);
  if (!supportsTemperature(provider, model)) {
    await addLog(runId, "debug", `Model ${model} does not accept a temperature; the agent's setting was not sent.`);
  }

  const question = typeof input === "string" ? input : JSON.stringify(input);
  const retrieved = await retrieve(deps, context, agent, question, signal);
  const system = retrieved ? `${agent.instructions}\n\n${citationInstructions}` : agent.instructions;
  const messages: LlmMessage[] = [{ role: "user", content: retrieved ? withPassages(question, retrieved) : question }];
  const total = { inputTokens: 0, outputTokens: 0, calls: [] as unknown[] };
  let toolCalls = 0;

  const loop = async () => {
    for (let iteration = 0; ; iteration++) {
      const remaining = limits.maxTotalTokens - total.inputTokens - total.outputTokens;
      if (remaining <= 0) {
        throw new LlmError("TOKEN_LIMIT_EXCEEDED", `The run reached its limit of ${limits.maxTotalTokens} tokens.`, false);
      }
      await deps.billing?.assertCredits();
      const response = await llm.complete(
        { provider, model, system, messages, tools: offered, temperature, maxTokens: Math.min(maxTokens, remaining) },
        { signal, onRetry: (message) => addLog(runId, "warn", message) },
      );
      await recordUsage(deps, runId, agent.version, response, total);
      // Billed by position in the run: a retried run does not pay twice for the same step.
      const { inputTokens, outputTokens } = response.usage;
      const charge = await deps.billing?.record(runId, `llm-${iteration + 1}`, { provider: response.provider, model: response.model, inputTokens, outputTokens });
      if (charge?.shortfall) await addLog(runId, "warn", `Credits ran out: ${charge.shortfall} credit(s) of this model call were not covered.`);

      if (response.stopReason === "refusal") {
        throw new LlmError("LLM_REFUSED", "The model declined to answer this request.", false);
      }
      const truncated = response.stopReason === "max_tokens" || response.stopReason === "length";

      if (!response.toolCalls.length) {
        if (!response.text) {
          throw new LlmError(
            "LLM_EMPTY_RESPONSE",
            truncated ? "The model reached the max tokens before answering. Raise it and run again." : "The model returned no text.",
            false,
          );
        }
        if (truncated) await addLog(runId, "warn", "The answer was cut off at the max tokens.");
        if (retrieved) await saveCitations(deps, runId, response.text, retrieved);
        return response.text;
      }

      // A cut-off turn can carry half-written arguments: never run those.
      if (truncated) throw new LlmError("LLM_TRUNCATED_TOOL_CALL", "The model reached the max tokens while requesting a tool.", false);
      if (iteration >= limits.maxToolIterations) {
        throw new LlmError("TOOL_ITERATION_LIMIT", `The agent was still calling tools after ${limits.maxToolIterations} rounds.`, false);
      }
      if (total.inputTokens + total.outputTokens >= limits.maxTotalTokens) {
        throw new LlmError("TOKEN_LIMIT_EXCEEDED", `The run reached its limit of ${limits.maxTotalTokens} tokens.`, false);
      }

      const results: LlmToolResult[] = [];
      for (const call of response.toolCalls) {
        await assertRunning(db, runId);
        if (signal.aborted) throw new LlmError("LLM_TIMEOUT", "Execution timed out.", false);
        results.push(await runTool(deps, context, agent.id, byName, call, ++toolCalls, signal));
      }
      messages.push({ role: "assistant", raw: response.raw }, { role: "tool", results });
    }
  };

  try {
    return await loop();
  } catch (error) {
    // Already final, and the worker reports it as a payment problem.
    if (error instanceof CreditsExhaustedError) throw error;
    // Running the whole job again would repeat tool calls that may have changed something.
    if (toolCalls === 0) throw error;
    if (error instanceof LlmError) throw new LlmError(error.code, error.message, false);
    throw new LlmError("AGENT_FAILED", error instanceof Error ? error.message : "Execution failed", false);
  }
}

/**
 * Passages for the question from the agent's knowledge sources, recorded in the run log.
 * Null when the agent has none.
 */
async function retrieve(
  { db, knowledge, addLog }: AgentRunDeps,
  context: RunContext,
  agent: AgentDefinition,
  question: string,
  signal: AbortSignal,
): Promise<Passage[] | null> {
  if (!knowledge) return null;
  const { runId } = context;
  const references = agent.knowledge ?? [];
  const listed = references.filter((reference) => UUID.test(reference));
  if (listed.length < references.length) {
    const unknown = references.filter((reference) => !UUID.test(reference)).join(", ");
    await addLog(runId, "warn", `These are not knowledge sources and are not searched: ${unknown}`);
  }
  const topK = agent.settings?.retrievalTopK ?? knowledge.topK;
  const query = question.trim().slice(0, 10_000);
  if (!query) return null;

  let found: Retrieval;
  try {
    found = await knowledge.client.retrieve(context, agent.id, { sourceIds: listed, query, topK }, signal);
  } catch (error) {
    // Answering without the sources an agent relies on would mislead. With none listed, carry on.
    if (listed.length) throw error;
    await addLog(runId, "warn", "Could not check for knowledge attached to this agent; continuing without it.");
    return null;
  }
  if (!found.linked) {
    if (listed.length) await addLog(runId, "warn", "None of the agent's knowledge sources exist in this workspace any more.");
    return null;
  }

  const message = found.results.length
    ? `Retrieved ${found.results.length} passage(s) from ${found.ready} knowledge source(s)`
    : `No relevant passages found (${found.ready} of ${found.linked} linked source(s) ready)`;
  await db.query(
    `INSERT INTO execution_logs (run_id, at_ms, level, message, step_id, usage)
     SELECT $1, GREATEST(0, EXTRACT(EPOCH FROM (now() - started_at)) * 1000)::integer, $2, $3, 'retrieval', $4::jsonb
     FROM execution_runs WHERE id = $1`,
    [
      runId,
      found.results.length ? "info" : "warn",
      message,
      // Which passages, not their text.
      JSON.stringify({
        topK,
        linkedSources: found.linked,
        readySources: found.ready,
        results: found.results.map(({ source_id, source_name, chunk_index, score }) => ({ sourceId: source_id, sourceName: source_name, chunkIndex: chunk_index, score })),
      }),
    ],
  );
  return found.results;
}

async function saveCitations({ db, addLog }: AgentRunDeps, runId: string, answer: string, passages: Passage[]) {
  const citations = citationsFor(answer, passages);
  await db.query("UPDATE execution_runs SET citations = $2::jsonb WHERE id = $1", [runId, JSON.stringify(citations)]);
  if (citations.length && !citations.some((citation) => citation.cited)) {
    await addLog(runId, "warn", "The answer does not cite any of the retrieved passages.");
  }
}

async function assertRunning(db: Database, runId: string) {
  const result = await db.query("SELECT status FROM execution_runs WHERE id = $1", [runId]);
  if ((result?.rows[0] as { status?: string } | undefined)?.status === "cancelled") {
    throw new LlmError("CANCELLED", "The run was cancelled.", false);
  }
}

async function runTool(
  deps: AgentRunDeps,
  context: RunContext,
  agentId: string,
  byName: Map<string, AgentTool>,
  call: LlmToolCall,
  number: number,
  signal: AbortSignal,
): Promise<LlmToolResult> {
  const { runId } = context;
  const tool = byName.get(call.name);
  const step = { id: `tool-${number}:${call.name}`, name: tool?.name ?? call.name, input: call.input };
  await deps.saveToolStep(runId, { ...step, status: "running", output: null, error: null });
  await deps.addLog(runId, "info", `Calling tool ${step.name}`);

  let outcome: Awaited<ReturnType<ToolsClient["execute"]>>;
  if (!tool) outcome = { ok: false, error: `There is no tool named "${call.name}".` };
  else if (!call.input || typeof call.input !== "object") outcome = { ok: false, error: "The arguments were not a JSON object." };
  else {
    await deps.beforeToolCall?.(runId, number);
    outcome = await deps.tools.execute(context, agentId, tool.id, call.input, AbortSignal.any([signal, AbortSignal.timeout(130_000)]));
  }

  const content = asText(outcome.ok ? outcome.result : `Tool failed: ${outcome.error}`);
  await deps.saveToolStep(runId, {
    ...step,
    status: outcome.ok ? "completed" : "failed",
    output: outcome.ok ? content : null,
    error: outcome.ok ? null : outcome.error,
  });
  await deps.addLog(
    runId,
    outcome.ok ? "success" : "error",
    outcome.ok ? `Tool ${step.name} returned ${content.length} characters` : `Tool ${step.name} failed: ${outcome.error.slice(0, 1000)}`,
  );
  return { id: call.id, content, isError: !outcome.ok };
}

/** Recorded before the answer is judged: the tokens were billed even if it is unusable. */
async function recordUsage(
  { db }: AgentRunDeps,
  runId: string,
  agentVersion: number,
  response: LlmResponse,
  total: { inputTokens: number; outputTokens: number; calls: unknown[] },
) {
  const { inputTokens, outputTokens, providerUsage } = response.usage;
  total.inputTokens += inputTokens;
  total.outputTokens += outputTokens;
  total.calls.push(providerUsage);
  const identity = { provider: response.provider, model: response.model, agentVersion };

  await db.query(
    `UPDATE execution_runs SET prompt_tokens = prompt_tokens + $2, completion_tokens = completion_tokens + $3,
     usage = $4::jsonb, updated_at = now() WHERE id = $1`,
    [
      runId,
      inputTokens,
      outputTokens,
      JSON.stringify({ ...identity, inputTokens: total.inputTokens, outputTokens: total.outputTokens, calls: total.calls }),
    ],
  );
  await db.query(
    `INSERT INTO execution_logs (run_id, at_ms, level, message, step_id, usage)
     SELECT $1, GREATEST(0, EXTRACT(EPOCH FROM (now() - started_at)) * 1000)::integer, 'info', $2, 'llm', $3::jsonb
     FROM execution_runs WHERE id = $1`,
    [
      runId,
      `${response.model} used ${inputTokens} input and ${outputTokens} output tokens`,
      JSON.stringify({ ...identity, inputTokens, outputTokens, providerUsage }),
    ],
  );
}
