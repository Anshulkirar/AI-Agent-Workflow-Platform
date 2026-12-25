import assert from "node:assert/strict";
import { test } from "node:test";
import { isTimeZone, nextRun } from "../src/index.ts";

const next = (cron: string, zone: string, after: string) => nextRun(cron, zone, new Date(after))?.toISOString();

test("runs on the wall clock of its time zone", () => {
  assert.equal(next("0 9 * * *", "Asia/Kolkata", "2026-12-25T00:00:00Z"), "2026-12-25T03:30:00.000Z");
  assert.equal(next("0 9 * * *", "UTC", "2026-12-25T09:00:00Z"), "2026-12-26T09:00:00.000Z");
});

test("runs once on the days the clocks change", () => {
  // 29 March 2026: London jumps from 01:00 to 02:00, so 01:30 does not exist.
  const spring = nextRun("30 1 * * *", "Europe/London", new Date("2026-03-29T00:00:00Z"))!;
  assert.equal(spring.toISOString().slice(0, 10), "2026-03-29");
  assert.equal(next("30 1 * * *", "Europe/London", spring.toISOString())?.slice(0, 10), "2026-03-30");
  // 25 October 2026: 01:30 happens twice.
  const autumn = nextRun("30 1 * * *", "Europe/London", new Date("2026-10-24T12:00:00Z"))!;
  assert.equal(next("30 1 * * *", "Europe/London", autumn.toISOString())?.slice(0, 10), "2026-10-26");
});

test("rejects what it cannot run", () => {
  assert.throws(() => nextRun("* * * * * *", "UTC"));
  assert.throws(() => nextRun("61 * * * *", "UTC"));
  assert.equal(nextRun("0 0 30 2 *", "UTC"), null);
  assert.equal(isTimeZone("Mars/Olympus"), false);
});
