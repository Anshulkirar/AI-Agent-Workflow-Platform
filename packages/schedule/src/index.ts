// Cron arithmetic, shared by the workflow service (which saves schedules) and the worker (which fires
// them), so both always agree on when the next run is.
import { Cron } from "croner";

export function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The first time strictly after `after` that matches `expression` on the wall clock of `timeZone`.
 * Across daylight saving: a time skipped in spring still runs once, and a repeated one runs once.
 * Null if it never matches (e.g. 30 February). Throws on an invalid expression.
 */
export function nextRun(expression: string, timeZone: string, after = new Date()): Date | null {
  // Five fields only: no seconds, so nothing can run more than once a minute.
  if (expression.trim().split(/\s+/).length !== 5) {
    throw new Error("Use five fields: minute hour day-of-month month day-of-week.");
  }
  return new Cron(expression.trim(), { timezone: timeZone, paused: true }).nextRun(after);
}
