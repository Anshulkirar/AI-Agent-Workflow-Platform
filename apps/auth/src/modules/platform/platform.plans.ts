// The plan editor. Price changes apply to new checkouts; existing provider subscriptions keep the
// price they were created with. Limit changes apply to current subscribers at once.
import { withTransaction, type Pool, type Queryable } from "@agentflow/db";
import { AppError } from "../../errors.js";
import type { PlanValues } from "./platform.schemas.js";

type PlanRow = {
  code: string;
  name: string;
  description: string;
  monthly_cents: number | null;
  yearly_cents: number | null;
  trial_days: number;
  entitlements: PlanValues["entitlements"];
  active: boolean;
  featured: boolean;
  highlights: string[];
  sort_order: number;
  subscribers: number;
};

const SELECT = `SELECT p.*, (SELECT count(*)::int FROM organization_subscriptions s WHERE s.plan_code = p.code) AS subscribers
                FROM subscription_plans p`;

const toPlan = (row: PlanRow) => ({
  code: row.code,
  name: row.name,
  description: row.description,
  monthlyCents: row.monthly_cents,
  yearlyCents: row.yearly_cents,
  trialDays: row.trial_days,
  entitlements: row.entitlements,
  active: row.active,
  featured: row.featured,
  highlights: row.highlights,
  sortOrder: row.sort_order,
  subscribers: row.subscribers,
});

export async function listPlans(db: Queryable) {
  const { rows } = await db.query<PlanRow>(`${SELECT} ORDER BY p.sort_order, p.code`);
  return rows.map(toPlan);
}

const invalid = (field: string, message: string) =>
  new AppError(400, "VALIDATION_ERROR", "Some fields are invalid.", [{ field, message }]);

function check(code: string, plan: PlanValues) {
  if ((plan.monthlyCents === null) !== (plan.yearlyCents === null)) {
    throw invalid("yearlyCents", "Set both prices, or neither for a sales-assisted plan.");
  }
  // Every lapsed or new organization is on "free", so it has to stay available and free.
  if (code === "free" && (!plan.active || plan.monthlyCents !== 0 || plan.yearlyCents !== 0 || plan.trialDays !== 0)) {
    throw invalid("active", "The free plan must stay active, cost nothing and have no trial.");
  }
}

const params = (code: string, plan: PlanValues) => [
  code, plan.name, plan.description, plan.monthlyCents, plan.yearlyCents, plan.trialDays,
  JSON.stringify(plan.entitlements), plan.active, plan.featured, plan.highlights, plan.sortOrder,
];

export async function createPlan(tx: Queryable, code: string, plan: PlanValues) {
  check(code, plan);
  const { rowCount } = await tx.query(
    `INSERT INTO subscription_plans
       (code, name, description, monthly_cents, yearly_cents, trial_days, entitlements, active, featured, highlights, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (code) DO NOTHING`,
    params(code, plan),
  );
  if (!rowCount) throw new AppError(409, "CONFLICT", "A plan with that code already exists.");
}

/** Returns what changed, for the audit log. */
export async function updatePlan(
  db: Pool,
  code: string,
  patch: { [K in keyof PlanValues]?: PlanValues[K] | undefined },
  confirmation: string | undefined,
  record: (tx: Queryable, changes: object) => Promise<void>,
) {
  await withTransaction(db, async (tx) => {
    const locked = await tx.query("SELECT 1 FROM subscription_plans WHERE code = $1 FOR UPDATE", [code]);
    if (!locked.rowCount) throw new AppError(404, "NOT_FOUND", "Plan not found.");
    const current = toPlan((await tx.query<PlanRow>(`${SELECT} WHERE p.code = $1`, [code])).rows[0]!);
    if (current.subscribers > 0 && confirmation !== code) {
      throw invalid("confirm", `This plan has subscribers. Type ${code} to confirm.`);
    }
    const given = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    const next = { ...current, ...given } as PlanValues;
    check(code, next);
    await tx.query(
      `UPDATE subscription_plans SET name=$2, description=$3, monthly_cents=$4, yearly_cents=$5, trial_days=$6,
         entitlements=$7, active=$8, featured=$9, highlights=$10, sort_order=$11
       WHERE code=$1`,
      params(code, next),
    );
    const changes = Object.fromEntries(
      Object.entries(given)
        .map(([key, value]) => [key, { from: current[key as keyof PlanValues], to: value }] as const)
        .filter(([, change]) => JSON.stringify(change.from) !== JSON.stringify(change.to)),
    );
    await record(tx, changes);
  });
}
