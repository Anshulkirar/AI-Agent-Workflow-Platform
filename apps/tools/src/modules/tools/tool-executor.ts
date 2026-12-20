import { createPool } from "@agentflow/db";
import { lookup } from "node:dns/promises";

type ToolForExecution = {
  definitionKey: string;
  config: Record<string, unknown>;
};

function numberConfig(value: unknown, fallback: number, min: number, max: number) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

async function withRetries<T>(attempts: number, operation: () => Promise<T>) {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function executeHttp(tool: ToolForExecution, credentials: Record<string, unknown> | null, input: unknown) {
  const url = String(tool.config.url ?? "");
  if (!url) throw new Error("HTTP tool is missing a URL.");
  const method = String(tool.config.method ?? "GET").toUpperCase();
  const baseHeaders = { ...(tool.config.headers as Record<string, string> | undefined) };
  const apiKey = credentials?.apiKey;
  const timeoutMs = numberConfig(tool.config.timeoutMs, 10_000, 100, 120_000);
  const retries = numberConfig(tool.config.retries, 1, 1, 5);
  let currentUrl = new URL(url);
  const initialOrigin = currentUrl.origin;
  const response = await withRetries(retries, async () => {
    for (let redirects = 0; redirects <= 5; redirects++) {
      await validateOutboundUrl(currentUrl);
      const headers = { ...baseHeaders };
      if (
        typeof apiKey === "string" &&
        apiKey &&
        currentUrl.origin === initialOrigin &&
        !Object.keys(headers).some((key) => key.toLowerCase() === "authorization")
      ) headers.Authorization = `Bearer ${apiKey}`;
      const candidate = await fetch(currentUrl, {
        method,
        headers,
        body: ["GET", "HEAD"].includes(method) ? undefined : JSON.stringify(input ?? {}),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (candidate.status >= 300 && candidate.status < 400) {
        const location = candidate.headers.get("location");
        if (!location) throw new Error("HTTP redirect response is missing a Location header.");
        if (redirects === 5) throw new Error("HTTP redirect limit exceeded.");
        currentUrl = new URL(location, currentUrl);
        continue;
      }
      return candidate;
    }
    throw new Error("HTTP redirect limit exceeded.");
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  if (!response.ok) throw new Error(`HTTP request failed with status ${response.status}.`);
  return { status: response.status, body };
}

async function validateOutboundUrl(url: URL) {
  if (process.env.NODE_ENV === "test" && ["localhost", "127.0.0.1", "::1"].includes(url.hostname)) return;
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("HTTP tools only allow public HTTPS URLs.");
  }
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isPrivateOrReservedAddress(address))) {
    throw new Error("HTTP tool URL resolves to a private or reserved address.");
  }
}

function isPrivateOrReservedAddress(address: string) {
  if (address.startsWith("::ffff:")) address = address.slice(7);
  if (address.includes(":")) {
    const normalized = address.toLowerCase();
    return normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb") ||
      normalized.startsWith("ff");
  }
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224;
}

async function executeWebSearch(tool: ToolForExecution, credentials: Record<string, unknown> | null, input: unknown) {
  const apiKey = typeof credentials?.apiKey === "string" ? credentials.apiKey : "";
  if (!apiKey) throw new Error("Web search credentials are missing.");
  const query = typeof input === "string" ? input : String((input as Record<string, unknown> | undefined)?.query ?? "");
  if (!query) throw new Error("Web search query is required.");
  const provider = String(tool.config.provider ?? "Brave Search");
  const timeoutMs = numberConfig(tool.config.timeoutMs, 10_000, 100, 120_000);
  const retries = numberConfig(tool.config.retries, 1, 1, 5);

  const response = await withRetries(retries, async () => {
    if (provider === "Tavily") {
      return fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: apiKey, query }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    }
    if (provider === "Bing") {
      const url = new URL("https://api.bing.microsoft.com/v7.0/search");
      url.searchParams.set("q", query);
      return fetch(url, { headers: { "Ocp-Apim-Subscription-Key": apiKey }, signal: AbortSignal.timeout(timeoutMs) });
    }
    if (provider === "Google Programmable Search") {
      const cx = String(tool.config.cx ?? "");
      if (!cx) throw new Error("Google Programmable Search requires a search engine ID.");
      const url = new URL("https://www.googleapis.com/customsearch/v1");
      url.searchParams.set("q", query);
      url.searchParams.set("cx", cx);
      url.searchParams.set("key", apiKey);
      return fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    }
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.searchParams.set("q", query);
    return fetch(url, { headers: { "X-Subscription-Token": apiKey, Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  if (!response.ok) throw new Error(`Search provider request failed with status ${response.status}.`);
  return body;
}

async function executePostgres(tool: ToolForExecution, credentials: Record<string, unknown> | null, input: unknown) {
  const connectionString = typeof credentials?.connectionString === "string" ? credentials.connectionString : "";
  if (!connectionString) throw new Error("PostgreSQL connection string is missing.");
  const query = typeof input === "string"
    ? input
    : String((input as Record<string, unknown> | undefined)?.query ?? tool.config.query ?? "");
  if (!query) throw new Error("SQL query is required.");
  const pool = createPool(connectionString);
  try {
    const result = await pool.query(query);
    return { rows: result.rows, rowCount: result.rowCount };
  } finally {
    await pool.end();
  }
}

export async function executeTool(
  tool: ToolForExecution,
  credentials: Record<string, unknown> | null,
  input: unknown,
) {
  if (tool.definitionKey === "http") return executeHttp(tool, credentials, input);
  if (tool.definitionKey === "web_search") return executeWebSearch(tool, credentials, input);
  if (tool.definitionKey === "postgres") return executePostgres(tool, credentials, input);
  throw new Error(`Tool definition '${tool.definitionKey}' does not support execution.`);
}
