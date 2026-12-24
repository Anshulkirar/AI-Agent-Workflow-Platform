import { internalHeaders } from "@agentflow/tenancy";
import type { RunContext } from "./tools-client.js";
import { LlmError } from "./llm/types.js";

export type Passage = {
  source_id: string;
  source_name: string;
  source_type: string;
  file_kind: string | null;
  source_url: string | null;
  chunk_index: number;
  content: string;
  score: number;
};

/** `linked` counts the agent's sources that exist in the run's workspace, `ready` those searchable. */
export type Retrieval = { linked: number; ready: number; results: Passage[] };

export type KnowledgeClient = {
  retrieve(
    context: RunContext,
    agentId: string,
    request: { sourceIds: string[]; query: string; topK: number },
    signal?: AbortSignal,
  ): Promise<Retrieval>;
};

export function createKnowledgeClient(baseUrl: string, internalToken: string): KnowledgeClient {
  return {
    async retrieve(context, agentId, request, signal) {
      const response = await fetch(`${baseUrl.replace(/\/$/, "")}/internal/agents/${agentId}/retrieve`, {
        method: "POST",
        headers: { "content-type": "application/json", ...internalHeaders(internalToken) },
        body: JSON.stringify({ ...context.tenant, ...request }),
        signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
        const message = `Knowledge retrieval failed: ${body?.error?.message ?? `the service returned ${response.status}`}`;
        // A server error may pass; a refused request won't.
        if (response.status >= 500) throw new Error(message);
        throw new LlmError("RETRIEVAL_FAILED", message, false);
      }
      return (await response.json()) as Retrieval;
    },
  };
}
