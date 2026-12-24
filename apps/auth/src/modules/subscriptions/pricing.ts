// The one place a price is worked out. The plans API shows what this returns and checkout charges
// it, both starting from subscription_plans (USD cents).
import type { Queryable } from "@agentflow/db";
import type { Config } from "../../config.js";
import { addTaxMinor, providerFor, usdCentsToInrMinor } from "./payment-providers.js";
import type { Interval, Provider } from "./provider-api.js";
import * as repository from "./subscriptions.repository.js";

export type Region = { provider: Provider; currency: "USD" | "INR"; taxName: string | null; taxRateBps: number };

/** Who collects from a customer in this country, in what currency and with what tax. */
export async function regionFor(db: Queryable, country: string | undefined): Promise<Region> {
  const tax = country ? await repository.regionalTaxRule(db, country) : null;
  const regional = country ? await repository.regionalPaymentConfig(db, country) : null;
  const provider = regional?.provider ?? providerFor(country, undefined);
  return {
    provider,
    currency: provider === "razorpay" ? "INR" : "USD",
    taxName: tax?.tax_name ?? null,
    taxRateBps: tax?.reverse_charge ? 0 : tax?.tax_rate_bps ?? 0,
  };
}

/** The exact amount charged, in minor units; null for a plan sold by the sales team. */
export function chargeFor(
  config: Config,
  plan: { monthly_cents: number | null; yearly_cents: number | null },
  interval: Interval,
  region: Pick<Region, "provider" | "taxRateBps">,
) {
  const usdCents = interval === "yearly" ? plan.yearly_cents : plan.monthly_cents;
  if (usdCents === null) return null;
  const net = region.provider === "razorpay" ? usdCentsToInrMinor(usdCents, config.RAZORPAY_INR_PER_USD ?? "83") : usdCents;
  return addTaxMinor(net, region.taxRateBps);
}

/** Limits are worded from the entitlements that are enforced, so the page can't promise others. */
function features(entitlements: Record<string, number>) {
  const line = (key: string, one: string, many: string) => {
    const value = entitlements[key];
    if (value === undefined) return [];
    if (value < 0) return [`Unlimited ${many}`];
    return [`${value.toLocaleString("en-US")} ${value === 1 ? one : many}`];
  };
  return [
    ...line("agents", "agent per workspace", "agents per workspace"),
    ...line("workflows", "workflow per workspace", "workflows per workspace"),
    ...line("team_members", "team member", "team members"),
    ...line("executions", "credit / month", "credits / month"),
    ...line("knowledge_gb", "GB of knowledge storage", "GB of knowledge storage"),
    ...line("history_days", "day of run history", "days of run history"),
  ];
}

export async function priceList(db: Queryable, config: Config, country?: string) {
  const region = await regionFor(db, country);
  const plans = await repository.listPlans(db);
  return {
    ...region,
    plans: plans.map((plan) => ({
      code: plan.code,
      name: plan.name,
      description: plan.description,
      featured: plan.featured,
      entitlements: plan.entitlements,
      features: [...features(plan.entitlements), ...plan.highlights],
      prices: { monthly: chargeFor(config, plan, "monthly", region), yearly: chargeFor(config, plan, "yearly", region) },
    })),
  };
}
