// Runs against the real test databases; skipped when they are not configured.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createPool } from "@agentflow/db";
import { migrate as migrateExecution } from "../../execution/src/migrate.js";
import { migrate as migrateWorkflow } from "../../workflow/src/migrate.js";
import { dispatchPending, fireDueSchedules, reconcile } from "../src/scheduler.js";

const workflowUrl = process.env.WORKFLOW_TEST_DATABASE_URL;
// The execution test database sits next to the real one (docker/postgres/init).
const executionUrl = process.env.EXECUTION_DATABASE_URL?.replace(/\/agentflow_execution$/, "/agentflow_execution_test");
const skip = !workflowUrl?.endsWith("_test") || !executionUrl?.endsWith("_test");

const workflowDb = createPool(skip ? "postgres://unused" : workflowUrl!);
const executionDb = createPool(skip ? "postgres://unused" : executionUrl!);
const queued: string[] = [];
const deps = { workflowDb, executionDb, enqueue: async (id: string) => void queued.push(id) };
const tenant = "33333333-3333-4333-8333-333333333333";

before(async () => {
  if (skip) return;
  await migrateWorkflow(workflowUrl!, "up", () => {});
  await migrateExecution(executionUrl!, "up", () => {});
});
after(() => Promise.all([workflowDb.end(), executionDb.end()]));

async function schedule(status = "active") {
  await workflowDb.query("TRUNCATE workflows CASCADE");
  await executionDb.query("DELETE FROM execution_runs WHERE organization_id = $1", [tenant]);
  queued.length = 0;
  const workflow = await workflowDb.query<{ id: string }>(
    "INSERT INTO workflows (user_id, organization_id, workspace_id, name, status) VALUES ($1,$1,$1,'Digest',$2) RETURNING id",
    [tenant, status],
  );
  await workflowDb.query(
    `INSERT INTO workflow_triggers (workflow_id, organization_id, workspace_id, created_by, type, name, cron, timezone, next_run_at, input)
     VALUES ($1,$2,$2,$2,'schedule','Daily','0 9 * * *','Asia/Kolkata','2026-12-20T03:30:00Z','{"a":1}')`,
    [workflow.rows[0]!.id, tenant],
  );
}
const events = async () => (await workflowDb.query("SELECT * FROM workflow_trigger_events")).rows;
const runs = async () => (await executionDb.query("SELECT * FROM execution_runs WHERE organization_id = $1", [tenant])).rows;

test("fires a due schedule once, however many workers try, and records the result", { skip }, async () => {
  await schedule();
  const now = new Date("2026-12-25T10:00:00Z");
  await Promise.all([fireDueSchedules(deps, now), fireDueSchedules(deps, now), fireDueSchedules(deps, now)]);
  // Five missed days become one firing, and the next one is tomorrow 09:00 in Kolkata.
  assert.equal((await events()).length, 1);
  const trigger = (await workflowDb.query("SELECT next_run_at FROM workflow_triggers")).rows[0];
  assert.equal(trigger.next_run_at.toISOString(), "2026-12-26T03:30:00.000Z");

  await Promise.all([dispatchPending(deps), dispatchPending(deps)]);
  assert.equal((await runs()).length, 1);
  assert.equal(queued.length, 1);

  // A crash after creating the run but before recording it: the retry finds the same run.
  await workflowDb.query("UPDATE workflow_trigger_events SET status = 'pending'");
  await dispatchPending(deps);
  const [run] = await runs();
  assert.equal((await runs()).length, 1);
  assert.deepEqual([run.trigger, run.source_name, run.input], ["schedule", "Digest", { a: 1 }]);

  await executionDb.query("UPDATE execution_runs SET status = 'failed', error_message = 'boom', completed_at = now() WHERE id = $1", [run.id]);
  await reconcile(deps);
  const [event] = await events();
  assert.deepEqual([event.status, event.run_status, event.run_error, Boolean(event.finished_at)], ["dispatched", "failed", "boom", true]);
});

test("records a skip instead of running an inactive workflow", { skip }, async () => {
  await schedule("paused");
  await fireDueSchedules(deps, new Date("2026-12-25T10:00:00Z"));
  await dispatchPending(deps);
  assert.equal((await events())[0]!.status, "skipped");
  assert.equal((await runs()).length, 0);
});
