import { z } from "zod";

export const runStatusSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
]);
export const createRunSchema = z.object({
  sourceType: z.enum(["agent", "workflow"]),
  sourceId: z.uuid(),
  input: z.union([z.string().max(100000), z.record(z.string(), z.unknown())]),
  trigger: z
    .enum(["manual", "api", "schedule", "webhook", "test", "rerun"])
    .default("api"),
  timeoutMs: z.number().int().min(100).max(3600000).default(300000),
  maxAttempts: z.number().int().min(1).max(10).default(1),
  rerunOf: z.uuid().optional(),
  /** Agent runs only: run this version instead of the current one. */
  agentVersion: z.number().int().positive().optional(),
  disableTools: z.boolean().default(false),
});

export const idempotencyKeySchema = z.string().min(1).max(200).optional();

export const logSchema = z.object({
  level: z.enum(["debug", "info", "success", "warn", "error"]),
  message: z.string().trim().min(1).max(4000),
  stepId: z.string().max(100).optional(),
});
export const retrySchema = z.object({
  timeoutMs: z.number().int().min(100).max(3600000).optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
});
