import { z } from "zod";

export const MAX_RANGE_DAYS = 366;
const DAY_MS = 86_400_000;

const isTimeZone = (value: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

export const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export const daysIn = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;

export const analyticsQuerySchema = z
  .object({
    from: z.iso.date(),
    /** Inclusive. */
    to: z.iso.date(),
    timezone: z.string().max(64).refine(isTimeZone, { error: "Unknown time zone." }).default("UTC"),
    /** Defaults to the current workspace; "all" is every workspace in the organization. */
    workspaceId: z.union([z.literal("all"), z.guid()]).optional(),
    sourceType: z.enum(["agent", "workflow"]).optional(),
    sourceId: z.guid().optional(),
    model: z.string().min(1).max(100).optional(),
  })
  .refine((query) => query.from <= query.to, { error: "The start date is after the end date.", path: ["from"] })
  .refine((query) => daysIn(query.from, query.to) <= MAX_RANGE_DAYS, {
    error: `Choose at most ${MAX_RANGE_DAYS} days.`,
    path: ["to"],
  });
