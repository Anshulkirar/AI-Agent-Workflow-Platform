"use client";

import { useState } from "react";
import { buttonVariants } from "@/components/ui/button";
import { Field, inputClass } from "@/components/ui/Field";
import { Switch } from "@/components/ui/Switch";
import { platform, useAdminData } from "./api";
import type { Plan } from "./Customers";
import { ActionDialog, money, smallButton, type Action } from "./kit";

const LIMITS = {
  agents: "Agents",
  workflows: "Workflows",
  team_members: "Team members",
  executions: "Monthly credits",
  usage_units: "Usage units",
  history_days: "History (days)",
  knowledge_gb: "Knowledge (GB)",
};

type Draft = {
  code: string;
  name: string;
  description: string;
  monthly: string;
  yearly: string;
  trialDays: string;
  sortOrder: string;
  highlights: string;
  active: boolean;
  featured: boolean;
  limits: Record<string, string>;
};

const price = (cents: number | null) => (cents === null ? "" : (cents / 100).toString());
const cents = (value: string) => (value.trim() === "" ? null : Math.round(Number(value) * 100));

const draftOf = (plan?: Plan): Draft => ({
  code: plan?.code ?? "",
  name: plan?.name ?? "",
  description: plan?.description ?? "",
  monthly: price(plan?.monthlyCents ?? null),
  yearly: price(plan?.yearlyCents ?? null),
  trialDays: String(plan?.trialDays ?? 0),
  sortOrder: String(plan?.sortOrder ?? 100),
  highlights: plan?.highlights.join("\n") ?? "",
  active: plan?.active ?? true,
  featured: plan?.featured ?? false,
  limits: Object.fromEntries(Object.keys(LIMITS).map((key) => [key, String(plan?.entitlements[key] ?? (key === "history_days" ? 30 : 0))])),
});

/** Holds its own inputs and copies every change into `draft`, which the dialog reads on submit. */
function PlanFields({ draft, creating }: { draft: Draft; creating: boolean }) {
  const [, setVersion] = useState(0);
  const change = (patch: Partial<Draft>) => {
    Object.assign(draft, patch);
    setVersion((version) => version + 1);
  };
  const text = (key: "code" | "name" | "description" | "monthly" | "yearly" | "trialDays" | "sortOrder", label: string) => (
    <Field label={label} htmlFor={`plan-${key}`}>
      <input id={`plan-${key}`} value={draft[key]} onChange={(event) => change({ [key]: event.target.value })} className={inputClass} />
    </Field>
  );
  return (
    <div className="space-y-3">
      {creating && text("code", "Code (permanent, lowercase)")}
      {text("name", "Name")}
      {text("description", "Description")}
      <div className="grid grid-cols-2 gap-3">
        {text("monthly", "Monthly price, USD")}
        {text("yearly", "Yearly price, USD")}
        {text("trialDays", "Trial days")}
        {text("sortOrder", "Sort order (higher = bigger)")}
      </div>
      <p className="text-xs text-muted-foreground">Leave both prices empty for a sales-assisted plan. Limits: -1 means unlimited.</p>
      <div className="grid grid-cols-2 gap-3">
        {Object.entries(LIMITS).map(([key, label]) => (
          <Field key={key} label={label} htmlFor={`limit-${key}`}>
            <input id={`limit-${key}`} type="number" value={draft.limits[key]} onChange={(event) => change({ limits: { ...draft.limits, [key]: event.target.value } })} className={inputClass} />
          </Field>
        ))}
      </div>
      <Field label="Highlights (one per line)" htmlFor="plan-highlights">
        <textarea id="plan-highlights" rows={3} value={draft.highlights} onChange={(event) => change({ highlights: event.target.value })} className={`${inputClass} h-auto py-2`} />
      </Field>
      <div className="flex gap-6 text-sm">
        <span className="flex items-center gap-2">
          <Switch label="Offered to customers" checked={draft.active} onCheckedChange={(active) => change({ active })} /> Offered to customers
        </span>
        <span className="flex items-center gap-2">
          <Switch label="Featured" checked={draft.featured} onCheckedChange={(featured) => change({ featured })} /> Featured
        </span>
      </div>
    </div>
  );
}

const body = (draft: Draft) => ({
  name: draft.name,
  description: draft.description,
  monthlyCents: cents(draft.monthly),
  yearlyCents: cents(draft.yearly),
  trialDays: Number(draft.trialDays),
  sortOrder: Number(draft.sortOrder),
  highlights: draft.highlights.split("\n").map((line) => line.trim()).filter(Boolean),
  active: draft.active,
  featured: draft.featured,
  entitlements: Object.fromEntries(Object.entries(draft.limits).map(([key, value]) => [key, Number(value)])),
});

export function Plans() {
  const { data: plans, error, reload } = useAdminData<Plan[]>("plans");
  const [action, setAction] = useState<Action | null>(null);

  const edit = (plan?: Plan) => {
    const draft = draftOf(plan);
    setAction({
      title: plan ? `Edit ${plan.name}` : "New plan",
      description: plan?.subscribers
        ? `${plan.subscribers} organization(s) are on this plan. Limit changes apply to them at once; anyone already paying keeps their old price.`
        : undefined,
      confirm: plan?.subscribers ? plan.code : undefined,
      submitLabel: plan ? "Save plan" : "Create plan",
      done: plan ? "Plan saved" : "Plan created",
      fields: <PlanFields draft={draft} creating={!plan} />,
      run: ({ reason, confirm }) =>
        plan
          ? platform("PATCH", `admin/plans/${plan.code}`, { ...body(draft), reason, confirm })
          : platform("POST", "admin/plans", { code: draft.code, ...body(draft), reason }),
    });
  };

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4">
      <button type="button" onClick={() => edit()} className={buttonVariants({ size: "sm" })}>
        New plan
      </button>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {!plans && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
      {plans?.map((plan) => (
        <div key={plan.code} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3 text-sm">
          <span>
            <span className="font-semibold">{plan.name}</span> <span className="text-muted-foreground">({plan.code})</span> ·{" "}
            {plan.monthlyCents === null ? "Sales-assisted" : `${money(plan.monthlyCents)}/mo · ${money(plan.yearlyCents!)}/yr`} · {plan.subscribers} subscribed
            {!plan.active && " · not offered"}
          </span>
          <button type="button" className={smallButton} onClick={() => edit(plan)}>
            Edit
          </button>
        </div>
      ))}
      {action && <ActionDialog key={action.title} action={action} onClose={() => setAction(null)} onDone={reload} />}
    </section>
  );
}
