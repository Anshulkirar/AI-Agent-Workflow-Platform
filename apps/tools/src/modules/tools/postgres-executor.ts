import { createPool } from "@agentflow/db";
import { allowedSchemas, assertReadOnlyQuery, SqlRejectedError } from "./sql-guard.js";

type Parameter = string | number | boolean | null;

function readInput(config: Record<string, unknown>, input: unknown, byModel: boolean) {
  const given = (input && typeof input === "object" ? input : {}) as { query?: unknown; params?: unknown };
  const configured = String(config.query ?? "");
  // A model may not replace a configured query; it can only supply its parameters.
  const query = byModel && configured
    ? configured
    : typeof input === "string" ? input : String(given.query ?? configured);
  if (!query) throw new SqlRejectedError("SQL query is required.");

  const params = given.params ?? [];
  const scalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);
  if (!Array.isArray(params) || params.length > 100 || !params.every(scalar)) {
    throw new SqlRejectedError("params must be a list of strings, numbers, booleans or nulls.");
  }
  return { query, params: params as Parameter[] };
}

/** A failure in words that carry no host, user, password or connection string. */
function safeError(error: unknown, connected: boolean) {
  if (error instanceof SqlRejectedError) return error;
  const { code, message } = error as { code?: string; message?: string };
  if (connected && code === "57014") return new Error("The query exceeded the time limit.");
  // SQLSTATE errors after connecting are about the query itself.
  if (connected && code && /^[0-9A-Z]{5}$/.test(code)) return new Error(`Query failed: ${message}`);
  return new Error("Could not connect to the database. Check the connection settings.");
}

export async function executePostgres(
  config: Record<string, unknown>,
  credentials: Record<string, unknown> | null,
  input: unknown,
  { byModel = false, platformDatabaseUrl }: { byModel?: boolean; platformDatabaseUrl?: string } = {},
) {
  const connectionString = typeof credentials?.connectionString === "string" ? credentials.connectionString : "";
  if (!connectionString) throw new Error("PostgreSQL connection string is missing.");
  const { query, params } = readInput(config, input, byModel);
  const schemas = allowedSchemas(config.allowedSchemas);
  await assertReadOnlyQuery(query, schemas);
  const requested = Number(config.timeoutMs) || 10_000;
  const timeoutMs = Math.round(Math.min(30_000, Math.max(100, requested)));

  let connected = false;
  let pool: ReturnType<typeof createPool> | undefined;
  try {
    pool = createPool(connectionString, { max: 1, connectionTimeoutMillis: 5_000, onError: () => {} });
    const client = await pool.connect();
    connected = true;
    try {
      await client.query("BEGIN TRANSACTION READ ONLY");
      await client.query(
        "SELECT set_config('statement_timeout', $1, true), set_config('search_path', $2, true)",
        [String(timeoutMs), schemas.map((schema) => `"${schema.replaceAll('"', '""')}"`).join(", ")],
      );
      // A workspace must never reach AgentFlow's own data, which holds every workspace. Asking the
      // server catches any host name or address that leads to it.
      if (platformDatabaseUrl) {
        const name = new URL(platformDatabaseUrl).pathname.slice(1);
        const own = await client.query("SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1", [name]);
        if (own.rowCount) throw new SqlRejectedError("Connecting to AgentFlow's own database server is not allowed.");
      }
      // The extended protocol takes exactly one statement, and values never become part of the SQL.
      const result = await client.query({ text: query, values: params, queryMode: "extended" } as { text: string; values: Parameter[] });
      return { rows: result.rows, rowCount: result.rowCount };
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  } catch (error) {
    throw safeError(error, connected);
  } finally {
    await pool?.end();
  }
}
