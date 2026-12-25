import { isTimeZone, nextRun } from "@agentflow/schedule";
import { z } from "zod";

const name = z.string().trim().min(1).max(100);
const input = z
  .record(z.string(), z.unknown())
  .refine((value) => JSON.stringify(value).length <= 100_000, "Input is too large.");
const cron = z.string().trim().max(100);
const timezone = z.string().max(100).refine(isTimeZone, "Unknown time zone.");

/** A cron expression that parses and has a next run. Checked with the time zone it will run in. */
export function nextRunOf(expression: string, zone: string): Date {
  let next: Date | null = null;
  let problem = "This schedule never runs.";
  try {
    next = nextRun(expression, zone);
  } catch (error) {
    problem = error instanceof Error ? error.message : "Invalid cron expression.";
  }
  if (!next) throw new z.ZodError([{ code: "custom", path: ["cron"], message: problem, input: expression }]);
  return next;
}

export const createTriggerSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("schedule"),
    name,
    cron,
    timezone,
    input: input.default({}),
    enabled: z.boolean().default(true),
  }),
  z.strictObject({ type: z.literal("webhook"), name, input: input.default({}), enabled: z.boolean().default(true) }),
]);

export const updateTriggerSchema = z.strictObject({
  name: name.optional(),
  cron: cron.optional(),
  timezone: timezone.optional(),
  input: input.optional(),
  enabled: z.boolean().optional(),
});
