import { existsSync } from "node:fs";
import { createPool } from "@agentflow/db";
import type { Pool } from "@agentflow/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { executePostgres } from "../src/modules/tools/postgres-executor.js";
import { assertReadOnlyQuery, SqlRejectedError } from "../src/modules/tools/sql-guard.js";

const rootEnv = new URL("../../../.env", import.meta.url);
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

describe("SQL validation", () => {
  it.each([
    "SELECT 1",
    "SELECT id, lower(name) FROM customers WHERE id = $1 ORDER BY 1 LIMIT 5",
    "SELECT * FROM public.orders o JOIN reporting.totals t ON t.id = o.id",
    "WITH big AS (SELECT * FROM orders WHERE total > 10) SELECT count(*), sum(total)::numeric(10,2) FROM big",
    "SELECT extract(year FROM created_at), trim(name), substring(name FROM 1 FOR 2) FROM orders GROUP BY 1, 2, 3",
    "SELECT CASE WHEN total IN (1, 2) THEN 'a' ELSE coalesce(note, 'b') END FROM orders UNION SELECT 'c'",
    "SELECT rank() OVER (PARTITION BY customer_id ORDER BY total DESC) FROM orders",
    "SELECT 'DROP TABLE x; DELETE' AS harmless_text",
  ])("allows %s", async (sql) => {
    await expect(assertReadOnlyQuery(sql, ["public", "reporting"])).resolves.toBeUndefined();
  });

  it.each([
    "INSERT INTO t VALUES (1)", "UPDATE t SET a = 1", "DELETE FROM t", "DROP TABLE t", "ALTER TABLE t ADD c int",
    "TRUNCATE t", "CREATE TABLE x (a int)", "GRANT ALL ON t TO public", "COPY t TO PROGRAM 'id'", "DO $$ BEGIN END $$",
    "SET search_path = secret", "COMMIT", "EXPLAIN ANALYZE DELETE FROM t", "CALL wipe()", "VACUUM",
    "SELECT 1; DELETE FROM t", "COMMIT; DROP TABLE t", "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x",
    "SELECT * INTO copied FROM t", "SELECT * FROM t FOR UPDATE",
    "SELECT * FROM secret.t", "SELECT * FROM (SELECT * FROM secret.t) s", "SELECT 1 WHERE EXISTS (SELECT 1 FROM secret.t)",
    "SELECT * FROM other.public.t", "SELECT * FROM pg_catalog.pg_authid", "SELECT * FROM pg_authid",
    "SELECT * FROM information_schema.tables", "TABLE secret.t", "SELECT 1 UNION SELECT a FROM secret.t",
    "SELECT pg_read_file('/etc/passwd')", "SELECT query_to_xml('SELECT * FROM secret.t', true, true, '')",
    "SELECT set_config('search_path', 'secret', false)", "SELECT pg_sleep(100)", "SELECT nextval('s')",
    "SELECT pg_terminate_backend(1)", "SELECT * FROM dblink('host=x', 'SELECT 1') AS t(a int)", "SELECT secret.lower('a')",
    "SELECT 'secret.t'::regclass", "SELECT 1 OPERATOR(secret.+) 2", "SELECT FROM (", "",
  ])("refuses %s", async (sql) => {
    await expect(assertReadOnlyQuery(sql, ["public"])).rejects.toThrow(SqlRejectedError);
  });
});

const url = process.env.TOOLS_TEST_DATABASE_URL!;

describe("execution on a real database", () => {
  let admin: Pool;
  const run = (input: unknown, config: Record<string, unknown> = {}, extra: object = {}) =>
    executePostgres({ allowedSchemas: "s4_open", ...config }, { connectionString: url }, input, extra);

  beforeAll(async () => {
    if (!url || !new URL(url).pathname.endsWith("_test")) throw new Error("TOOLS_TEST_DATABASE_URL must name a *_test database.");
    admin = createPool(url);
    await admin.query(`DROP SCHEMA IF EXISTS s4_open, s4_secret CASCADE;
      CREATE SCHEMA s4_open; CREATE SCHEMA s4_secret;
      CREATE TABLE s4_open.items (id int, name text); INSERT INTO s4_open.items VALUES (1, 'one'), (2, 'two');
      CREATE TABLE s4_secret.keys (value text); INSERT INTO s4_secret.keys VALUES ('top-secret')`);
  });
  afterAll(async () => {
    await admin.query("DROP SCHEMA s4_open, s4_secret CASCADE");
    await admin.end();
  });

  it("runs a parameterized read without letting the value become SQL", async () => {
    expect((await run({ query: "SELECT name FROM items WHERE id = $1", params: [2] })).rows).toEqual([{ name: "two" }]);
    expect((await run({ query: "SELECT name FROM items WHERE name = $1", params: ["x' OR '1'='1"] })).rows).toEqual([]);
  });

  it("keeps a model to the configured query", async () => {
    const result = await run({ query: "SELECT * FROM s4_secret.keys", params: [1] }, { query: "SELECT name FROM items WHERE id = $1" }, { byModel: true });
    expect(result.rows).toEqual([{ name: "one" }]);
  });

  it("cannot write or read a restricted schema, even for a direct caller with old settings", async () => {
    await expect(run("DELETE FROM items", { allowWrites: true })).rejects.toThrow("Only read-only");
    await expect(run("SELECT * FROM s4_secret.keys")).rejects.toThrow('schema "s4_secret"');
    await expect(run("SELECT * FROM keys")).rejects.toThrow("does not exist");
    await expect(run("SELECT 1", { allowedSchemas: "pg_catalog" })).rejects.toThrow("cannot be allowed");
    expect((await admin.query("SELECT count(*) FROM s4_open.items")).rows[0]).toEqual({ count: "2" });
  });

  it("stops a slow query", async () => {
    const slow = "SELECT count(*) FROM generate_series(1, 100000) a, generate_series(1, 100000) b";
    await expect(run(slow, { timeoutMs: 100 })).rejects.toThrow("time limit");
  });

  it("refuses AgentFlow's own database server", async () => {
    await expect(run("SELECT 1", {}, { platformDatabaseUrl: url })).rejects.toThrow("own database server");
  });

  it.each([
    ["a wrong password", (u: URL) => { u.password = "not-the-password"; }],
    ["an unreachable host", (u: URL) => { u.hostname = "no-such-host.invalid"; }],
  ])("reveals no connection details for %s", async (_label, change) => {
    const bad = new URL(url);
    change(bad);
    const error = await executePostgres({}, { connectionString: bad.href }, "SELECT 1").catch((e: Error) => e);
    expect((error as Error).message).toBe("Could not connect to the database. Check the connection settings.");
  });
});

describe("another workspace's database tool", () => {
  const ids = { user: "1", org: "2", workspace: "3", tool: "4", other: "5" };
  const uuid = (digit: string) => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
  // Returns the tool only to the scope that owns it, like the real WHERE clause.
  const db = {
    query: async (sql: string, values: unknown[] = []) => {
      expect(sql).toContain("organization_id = $2 AND workspace_id = $3");
      const owned = values[1] === uuid(ids.org) && values[2] === uuid(ids.workspace);
      return { rows: owned ? [{}] : [], rowCount: owned ? 1 : 0 };
    },
  } as unknown as Pool;
  const app = buildApp({
    config: loadConfig({
      NODE_ENV: "test", LOG_LEVEL: "silent", INTERNAL_API_TOKEN: "test-internal-token-of-at-least-32-characters",
      TOOLS_DATABASE_URL: "postgres://unused@127.0.0.1/unused", TOOL_CREDENTIALS_KEY: "test-only-key-of-at-least-32-characters",
    }),
    db,
    resolveMembership: async () => ({ organizationId: uuid(ids.org), workspaceId: uuid(ids.other), role: "owner" }),
  });
  afterAll(() => app.close());

  it("is not found, by direct call or workflow step", async () => {
    const direct = await app.inject({
      method: "POST", url: `/tools/${uuid(ids.tool)}/execute`, headers: { "x-user-id": uuid(ids.user) }, payload: { query: "SELECT 1" },
    });
    const step = await app.inject({
      method: "POST", url: `/internal/tools/${uuid(ids.tool)}/execute`,
      headers: { "x-internal-token": "test-internal-token-of-at-least-32-characters" },
      payload: { userId: uuid(ids.user), organizationId: uuid(ids.org), workspaceId: uuid(ids.other), input: "SELECT 1" },
    });
    expect([direct.statusCode, step.statusCode]).toEqual([404, 404]);
  });
});
