import { z } from "zod";

export const MAX_CASES = 50;

const caseSchema = z
  .object({
    id: z.uuid().optional(),
    name: z.string().trim().min(1).max(200),
    input: z.string().trim().min(1).max(20_000),
    check: z.enum(["contains", "not_contains", "equals", "none"]).default("contains"),
    expected: z.string().max(20_000).default(""),
  })
  .refine((test) => test.check === "none" || test.expected.trim() !== "", { path: ["expected"], message: "This check needs an expected value." });

export const datasetSchema = z.object({
  name: z.string().trim().min(1).max(200),
  cases: z.array(caseSchema).min(1).max(MAX_CASES),
});

export const startEvaluationSchema = z.object({
  datasetId: z.uuid(),
  version: z.number().int().positive(),
  /** Off unless asked for: tools act for real, once per case. */
  allowTools: z.boolean().default(false),
});
