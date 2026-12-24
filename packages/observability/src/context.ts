import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

/** What ties log lines and outgoing calls to the request or job that caused them. */
export type Context = { traceId?: string; requestId?: string; runId?: string; jobId?: string };

const storage = new AsyncLocalStorage<Context>();

export const currentContext = (): Context => storage.getStore() ?? {};
export const withContext = <T>(context: Context, work: () => T): T => storage.run(context, work);

export const newTraceId = () => randomBytes(16).toString("hex");
/** A run's trace id is its own id, so every log of a run can be found from either. */
export const traceIdForRun = (runId: string) => runId.replaceAll("-", "").toLowerCase();

/** W3C `traceparent`: version-traceid-spanid-flags. */
export const traceparent = (traceId: string) => `00-${traceId}-${randomBytes(8).toString("hex")}-01`;
export function parseTraceId(header: unknown): string | undefined {
  const match = typeof header === "string" ? /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(header) : null;
  return match?.[1];
}

/** Headers to add to a call to another AgentFlow service. */
export function traceHeaders(): Record<string, string> {
  const { traceId, requestId } = currentContext();
  return {
    ...(traceId && { traceparent: traceparent(traceId) }),
    ...(requestId && { "x-request-id": requestId }),
  };
}
