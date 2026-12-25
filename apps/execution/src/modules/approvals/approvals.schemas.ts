import { z } from "zod";

const comment = z.string().trim().max(2000);

export const listSchema = z.object({
  status: z.enum(["pending", "approved", "rejected", "expired", "cancelled"]).optional(),
  runId: z.uuid().optional(),
  /** Only pending approvals the caller may decide. */
  actionable: z.enum(["true", "false"]).default("false"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const decisionSchema = z
  .object({ decision: z.enum(["approve", "reject"]), comment: comment.optional() })
  .refine((body) => body.decision === "approve" || body.comment, { path: ["comment"], message: "Say why you are rejecting." });

export const commentSchema = z.object({ comment: comment.min(1) });
