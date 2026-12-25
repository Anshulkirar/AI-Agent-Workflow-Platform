import { z } from "zod";

const reason = z.string({ error: "Say why." }).trim().min(5, { error: "Say why (at least 5 characters)." }).max(500);
/** What the administrator typed to confirm; compared with the target's name. */
const confirm = z.string({ error: "Type the confirmation." }).trim().max(254);

export const elevateSchema = z
  .object({
    password: z.string().min(1).max(200),
    code: z.string().regex(/^\d{6}$/).optional(),
    recoveryCode: z.string().max(64).optional(),
  })
  .refine((value) => value.code || value.recoveryCode, { error: "Enter your authenticator code.", path: ["code"] });

const page = {
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};
export const userListSchema = z.object({ ...page, status: z.enum(["active", "suspended"]).optional() });
export const organizationListSchema = z.object({
  ...page,
  plan: z.string().max(50).optional(),
  status: z.enum(["trialing", "active", "past_due", "canceled", "expired"]).optional(),
});
export const paymentListSchema = z.object({
  ...page,
  status: z.enum(["succeeded", "failed", "refunded"]).optional(),
  provider: z.enum(["stripe", "razorpay"]).optional(),
});
export const auditListSchema = z.object({ ...page, action: z.string().max(100).optional() });

export const suspendSchema = z.object({ suspended: z.boolean(), reason, confirm: confirm.optional() });
export const impersonateSchema = z.object({ reason });

export const assignPlanSchema = z.object({
  planCode: z.string().min(1).max(50),
  interval: z.enum(["monthly", "yearly"]).optional(),
  /** When a granted plan ends. Left out: it doesn't. */
  periodEnd: z.iso.date().optional(),
  reason,
  confirm,
});
export const cancelSchema = z.object({ atPeriodEnd: z.boolean(), reason, confirm });
export const refundSchema = z.object({
  /** Left out: everything not yet refunded. */
  amountMinor: z.number().int().positive().optional(),
  reason,
  confirm,
});

/** -1 means unlimited. */
const limit = z.number().int().min(-1).max(1_000_000_000);
const entitlements = z.strictObject({
  agents: limit,
  workflows: limit,
  team_members: limit,
  executions: limit,
  usage_units: limit,
  history_days: z.number().int().min(1).max(3650),
  knowledge_gb: limit,
});
const price = z.number().int().min(0).max(100_000_000).nullable();
const planFields = {
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300),
  monthlyCents: price,
  yearlyCents: price,
  trialDays: z.number().int().min(0).max(90),
  entitlements,
  active: z.boolean(),
  featured: z.boolean(),
  highlights: z.array(z.string().trim().min(1).max(80)).max(10),
  sortOrder: z.number().int().min(0).max(10_000),
};

export const createPlanSchema = z.object({
  code: z.string().regex(/^[a-z][a-z0-9_-]{1,29}$/, { error: "Use lowercase letters, numbers, - or _." }),
  ...planFields,
  reason,
});
export const updatePlanSchema = z.object(planFields).partial().extend({ reason, confirm: confirm.optional() });

export type PlanValues = z.output<z.ZodObject<typeof planFields>>;
