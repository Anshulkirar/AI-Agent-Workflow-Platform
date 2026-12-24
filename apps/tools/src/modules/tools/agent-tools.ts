import { headerMap } from "./tool-executor.js";
import type { ToolRow } from "./tools.repository.js";

type Config = Record<string, unknown>;

const asObject = (value: unknown): Config =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Config) : {};

const noArguments = { type: "object", properties: {} };
const queryOnly = (description: string) => ({
  type: "object",
  properties: { query: { type: "string", description } },
  required: ["query"],
});

/** What a model is told about a tool. Built here so configuration and secrets never leave the service. */
export function describeForModel(row: ToolRow) {
  const config = asObject(row.config);
  let hint = "";
  let inputSchema: Config = noArguments;

  if (row.definition_key === "http" || row.definition_key === "custom") {
    const method = String(config.method ?? "GET").toUpperCase();
    try {
      // Without the query string: it is a common place for keys.
      const url = new URL(String(config.url));
      hint = `Sends ${method} ${url.origin}${url.pathname}.`;
    } catch {
      hint = `Sends a ${method} request to its configured URL.`;
    }
    // The URL is fixed by configuration. Only requests with a body take arguments.
    if (!["GET", "HEAD"].includes(method)) {
      const stored = asObject(row.input_schema);
      inputSchema = stored.type === "object" ? stored : { type: "object", additionalProperties: true };
    }
  } else if (row.definition_key === "web_search") {
    hint = "Searches the public web.";
    inputSchema = queryOnly("The search query.");
  } else if (row.definition_key === "postgres") {
    const params = { type: "array", items: {}, description: "Values for $1, $2, ... in order." };
    if (config.query) {
      hint = "Runs a predefined PostgreSQL query.";
      if (String(config.query).includes("$1")) inputSchema = { type: "object", properties: { params }, required: ["params"] };
    } else {
      hint = "Runs one read-only SELECT on PostgreSQL.";
      const schema = queryOnly("A single SELECT statement.");
      inputSchema = { ...schema, properties: { ...schema.properties, params } };
    }
  }

  return {
    id: row.id,
    name: row.name,
    description: [row.description, hint].filter(Boolean).join(" "),
    inputSchema,
  };
}

const HIDDEN = "[redacted]";

function secretsOf(credentials: Config | null, config: Config) {
  const values = [...Object.values(credentials ?? {}), ...Object.values(asObject(config.headers))];
  try {
    values.push(...Object.values(headerMap(credentials?.headers)));
  } catch {}
  const connection = credentials?.connectionString;
  if (typeof connection === "string") {
    try {
      const { password } = new URL(connection);
      values.push(password, decodeURIComponent(password));
    } catch {}
  }
  // Very short values would blank out ordinary text.
  return values.filter((value): value is string => typeof value === "string" && value.length >= 6);
}

/** Removes this tool's own secrets from anything it returns: a response or error can echo them. */
export function redactSecrets<T>(value: T, credentials: Config | null, config: Config): T {
  const secrets = secretsOf(credentials, config).sort((a, b) => b.length - a.length);
  const clean = (item: unknown): unknown => {
    if (typeof item === "string") {
      return secrets
        .reduce((text, secret) => text.replaceAll(secret, HIDDEN), item)
        .replace(/\b(postgres(?:ql)?:\/\/)[^\s"']+/gi, `$1${HIDDEN}`);
    }
    if (Array.isArray(item)) return item.map(clean);
    if (item instanceof Date) return item.toISOString();
    if (item && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, clean(entry)]));
    }
    return item;
  };
  return clean(value) as T;
}
