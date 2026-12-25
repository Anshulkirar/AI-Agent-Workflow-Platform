import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createPool } from "@agentflow/db";
import { beginRun, completeRun, endAttempt, unfinishedRuns } from "../src/run-state.js";

const url = process.env.EXECUTION_TEST_DATABASE_URL;
const id = "11111111-1111-4111-8111-111111111111";

describe("run state under redelivery", { skip: !url && "EXECUTION_TEST_DATABASE_URL is not set" }, () => {
  // One connection, so that the temporary tables (which hide the real ones) are always visible.
  const db = url ? createPool(url, { max: 1 }) : (null as never);
  const status = async () => (await db.query("SELECT status, attempt, error_code FROM execution_runs")).rows[0];
  const insert = (state: string, attempt = 0, maxAttempts = 1) =>
    db.query("INSERT INTO execution_runs (id, status, attempt, max_attempts, updated_at) VALUES ($1, $2, $3, $4, now() - interval '2 minutes')", [id, state, attempt, maxAttempts]);

  before(async () => {
    await db.query(`CREATE TEMP TABLE execution_runs (id uuid PRIMARY KEY, status text, attempt int, max_attempts int, output jsonb,
      error_code text, error_message text, duration_ms int, started_at timestamptz, completed_at timestamptz,
      created_at timestamptz DEFAULT now(), updated_at timestamptz, graph jsonb, waiting_ms bigint NOT NULL DEFAULT 0)`);
    await db.query("CREATE TEMP TABLE workflow_node_runs (run_id uuid, node_kind text, status text)");
  });
  beforeEach(() => db.query("TRUNCATE execution_runs, workflow_node_runs"));
  after(() => db.end());

  it("runs a finished run no second time", async () => {
    for (const state of ["completed", "failed", "cancelled"]) {
      await db.query("TRUNCATE execution_runs");
      await insert(state);
      assert.equal(await beginRun(db, id, 3), null);
    }
  });

  it("reruns an interrupted run, and lets only the new attempt finish it", async () => {
    await insert("queued");
    assert.deepEqual(await beginRun(db, id, 3), { attempt: 1 });
    assert.deepEqual(await beginRun(db, id, 3), { attempt: 2 });
    assert.equal(await completeRun(db, id, 1, "stale"), false);
    assert.equal(await endAttempt(db, id, 1, "stale", null, true), null);
    assert.equal(await completeRun(db, id, 2, "fresh"), true);
    assert.equal((await status()).status, "completed");
  });

  it("does not repeat an interrupted run that called a tool", async () => {
    await insert("running", 1, 5);
    await db.query("INSERT INTO workflow_node_runs VALUES ($1, 'tool', 'running')", [id]);
    assert.ok("failed" in (await beginRun(db, id, 3))!);
    assert.equal((await status()).error_code, "WORKER_INTERRUPTED");
  });

  it("stops after the retry limit, for crashes and for errors", async () => {
    await insert("running", 3, 1);
    assert.ok("failed" in (await beginRun(db, id, 3))!);
    await db.query("TRUNCATE execution_runs");
    await insert("queued", 0, 2);
    await beginRun(db, id, 3);
    assert.equal(await endAttempt(db, id, 1, "boom", null, false), "retry");
    await beginRun(db, id, 3);
    assert.equal(await endAttempt(db, id, 2, "boom", null, false), "failed");
  });

  it("finds a saved run that was never pushed", async () => {
    await insert("queued");
    assert.deepEqual(await unfinishedRuns(db), [id]);
  });
});
