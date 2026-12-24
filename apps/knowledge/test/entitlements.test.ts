import { createPool } from "@agentflow/db";
import { createEmbeddingProvider } from "@agentflow/embeddings";
import { recordUrlSize, type ResolveEntitlements } from "@agentflow/tenancy";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { migrate } from "../src/migrate.js";

const rootEnv = new URL("../../../.env", import.meta.url);
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

/* Needs KNOWLEDGE_TEST_DATABASE_URL (a *_test database, rows are deleted) and REDIS_URL. */
const url = process.env.KNOWLEDGE_TEST_DATABASE_URL;
const GB = 1024 ** 3;
const user = "11111111-1111-4111-8111-111111111111";

describe.skipIf(!url)("plan limit on knowledge storage", () => {
  if (url && !new URL(url).pathname.endsWith("_test")) throw new Error("Use a *_test database.");
  const db = url ? createPool(url, { max: 6 }) : (null as never);
  const resolveEntitlements: ResolveEntitlements = async () => ({ planCode: "free", planName: "Free", entitlements: { knowledge_gb: 1 } });
  let app: ReturnType<typeof buildApp>;
  const files = mkdtempSync(join(tmpdir(), "knowledge-test-"));

  beforeAll(async () => {
    await migrate(url!, "up", () => {});
    const config = loadConfig({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      INTERNAL_API_TOKEN: "test-internal-token-of-at-least-32-characters",
      KNOWLEDGE_DATABASE_URL: url,
      REDIS_URL: process.env.REDIS_URL,
      KNOWLEDGE_STORAGE_DIR: files,
    });
    app = buildApp({
      config,
      db,
      resolveEntitlements,
      resolveMembership: async () => ({ organizationId: user, workspaceId: user, role: "owner" }),
      embedder: createEmbeddingProvider({ provider: "mock" }),
    });
    await app.ready();
  });
  const clear = () => db.query("DELETE FROM knowledge_sources WHERE organization_id = $1", [user]);
  beforeEach(clear);
  afterAll(async () => {
    await clear();
    await app.close();
    await db.end();
    rmSync(files, { recursive: true, force: true });
  });

  /** An existing source taking all but `free` bytes of the plan's 1 GB. */
  const fill = (free: number) =>
    db.query(
      `INSERT INTO knowledge_sources (user_id, name, type, organization_id, workspace_id, status, size_bytes)
       VALUES ($1, 'big', 'text', $1, $1, 'ready', $2)`,
      [user, GB - free],
    );
  const post = (payload: object) => app.inject({ method: "POST", url: "/knowledge", headers: { "x-user-id": user }, payload });
  const text = (length: number) => post({ type: "text", name: "note", text: "a".repeat(length), collectionId: "general" });
  const link = () => post({ type: "url", name: "site", url: "https://example.com", collectionId: "general" });
  const upload = (length: number) =>
    app.inject({
      method: "POST",
      url: "/knowledge/upload",
      headers: { "x-user-id": user, "content-type": "multipart/form-data; boundary=x" },
      payload: `--x\r\ncontent-disposition: form-data; name="file"; filename="a.txt"\r\ncontent-type: text/plain\r\n\r\n${"a".repeat(length)}\r\n--x--\r\n`,
    });

  it("refuses text and files that would go over", async () => {
    await fill(100);
    expect((await text(101)).statusCode).toBe(402);
    const refused = await upload(101);
    expect(refused.statusCode).toBe(402);
    expect(refused.json().error).toMatchObject({ code: "PLAN_LIMIT_REACHED", message: expect.stringContaining("1 GB") });
    expect((await upload(60)).statusCode).toBe(201);
    expect((await text(40)).statusCode).toBe(201);
    expect((await text(1)).statusCode).toBe(402);
    expect((await link()).statusCode).toBe(402);
  });

  it("holds under concurrent requests", async () => {
    await fill(100);
    const results = await Promise.all(Array.from({ length: 6 }, () => text(60)));
    expect(results.filter((result) => result.statusCode === 201)).toHaveLength(1);
  });

  it("applies to a URL once its size is known", async () => {
    await fill(100);
    const source = (await link()).json();
    const record = (bytes: number) => recordUrlSize(db, { id: source.id, workspaceId: user, bytes, maxBytes: GB });
    expect(await record(101)).toBe(false);
    expect(await record(100)).toBe(true);
    // Fetching the same URL again doesn't count its old size twice.
    expect(await record(100)).toBe(true);
    expect((await text(1)).statusCode).toBe(402);
  });
});
