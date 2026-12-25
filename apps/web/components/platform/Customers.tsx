"use client";

import { useState } from "react";
import { Field, Select, inputClass } from "@/components/ui/Field";
import { platform, useAdminData } from "./api";
import { ActionDialog, ListSection, money, smallButton, when, type Action } from "./kit";

type User = { id: string; email: string; name: string; suspended_at: string | null; is_platform_admin: boolean };
type Organization = {
  id: string;
  name: string;
  slug: string;
  plan_code: string | null;
  status: string | null;
  billing_interval: string | null;
  current_period_end: string | null;
  billed_by: string | null;
  member_count: number;
};
type Refund = { id: string; amountMinor: number; status: string; reason: string | null; unanswered: boolean };
type Payment = {
  id: string;
  provider: string;
  provider_payment_id: string;
  amount_minor: number;
  currency: string;
  status: string;
  created_at: string;
  organization_name: string;
  organization_slug: string;
  refunds: Refund[];
};
export type Plan = {
  code: string;
  name: string;
  description: string;
  monthlyCents: number | null;
  yearlyCents: number | null;
  trialDays: number;
  entitlements: Record<string, number>;
  active: boolean;
  featured: boolean;
  highlights: string[];
  sortOrder: number;
  subscribers: number;
};

/** The open dialog and the table to refresh after it. */
function useAction() {
  const [open, setOpen] = useState<{ action: Action; reload: () => void } | null>(null);
  return {
    start: (action: Action, reload: () => void) => setOpen({ action, reload }),
    dialog: open && <ActionDialog key={open.action.title} action={open.action} onClose={() => setOpen(null)} onDone={open.reload} />,
  };
}

export function Users() {
  const { start, dialog } = useAction();
  return (
    <>
      <ListSection<User>
        path="users"
        searchLabel="Email or name"
        filters={[{ key: "status", label: "Status", options: ["active", "suspended"] }]}
        columns={[
          ["Email", (user) => user.email],
          ["Name", (user) => user.name],
          ["Status", (user) => (user.suspended_at ? "Suspended" : "Active") + (user.is_platform_admin ? " · platform admin" : "")],
        ]}
        actions={(user, reload) =>
          !user.is_platform_admin && (
            <>
              {!user.suspended_at && (
                <button
                  type="button"
                  className={smallButton}
                  onClick={() =>
                    start(
                      {
                        title: `View as ${user.email}`,
                        description: "You'll see the product as they do for up to 30 minutes. You can't change anything, and this is logged.",
                        submitLabel: "Start viewing",
                        done: "Impersonation started",
                        run: async ({ reason }) => {
                          await platform("POST", `admin/users/${user.id}/impersonate`, { reason });
                          window.location.assign("/dashboard");
                        },
                      },
                      reload,
                    )
                  }
                >
                  View as
                </button>
              )}
              <button
                type="button"
                className={smallButton}
                onClick={() => {
                  const suspended = !user.suspended_at;
                  start(
                    {
                      title: `${suspended ? "Suspend" : "Reactivate"} ${user.email}`,
                      description: suspended ? "They're signed out everywhere and can't sign in until reactivated." : undefined,
                      confirm: suspended ? user.email : undefined,
                      submitLabel: suspended ? "Suspend" : "Reactivate",
                      done: suspended ? "User suspended" : "User reactivated",
                      run: ({ reason, confirm }) => platform("PATCH", `admin/users/${user.id}`, { suspended, reason, confirm }),
                    },
                    reload,
                  );
                }}
              >
                {user.suspended_at ? "Reactivate" : "Suspend"}
              </button>
            </>
          )
        }
      />
      {dialog}
    </>
  );
}

function AssignFields({ organization, plans, choice }: { organization: Organization; plans: Plan[]; choice: Record<string, string> }) {
  return (
    <>
      <Field label="Plan">
        <Select defaultValue={organization.plan_code ?? "free"} onChange={(event) => (choice.planCode = event.target.value)}>
          {plans.map((plan) => (
            <option key={plan.code} value={plan.code}>
              {plan.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Billing interval">
        <Select defaultValue={choice.interval} onChange={(event) => (choice.interval = event.target.value)}>
          <option value="monthly">monthly</option>
          <option value="yearly">yearly</option>
        </Select>
      </Field>
      <Field label="Ends on (optional)" htmlFor="assign-end">
        <input id="assign-end" type="date" onChange={(event) => (choice.periodEnd = event.target.value)} className={inputClass} />
      </Field>
    </>
  );
}

export function Subscriptions() {
  const { start, dialog } = useAction();
  const { data: plans = [] } = useAdminData<Plan[]>("plans");
  return (
    <>
      <ListSection<Organization>
        path="organizations"
        searchLabel="Organization name or URL name"
        filters={[
          { key: "plan", label: "Plan", options: plans.map((plan) => plan.code) },
          { key: "status", label: "Status", options: ["trialing", "active", "past_due", "canceled", "expired"] },
        ]}
        columns={[
          ["Organization", (row) => (<>{row.name}<span className="block text-xs text-muted-foreground">{row.slug}</span></>)],
          ["Members", (row) => row.member_count],
          ["Plan", (row) => `${row.plan_code ?? "—"} (${row.billing_interval ?? "—"})`],
          ["Status", (row) => row.status ?? "—"],
          ["Period ends", (row) => when(row.current_period_end)],
          ["Billed by", (row) => row.billed_by ?? "not billed"],
        ]}
        actions={(row, reload) => {
          const cancel = (atPeriodEnd: boolean) =>
            start(
              {
                title: `Cancel ${row.name}'s plan ${atPeriodEnd ? "at period end" : "now"}`,
                description: row.billed_by ? `This also cancels the subscription at ${row.billed_by}. It does not refund anything.` : "Access changes; no money moves.",
                confirm: row.slug,
                submitLabel: "Cancel plan",
                done: "Subscription canceled",
                run: ({ reason, confirm }) => platform("POST", `admin/subscriptions/${row.id}/cancel`, { atPeriodEnd, reason, confirm }),
              },
              reload,
            );
          const cancellable = row.status !== "expired" && (row.plan_code !== "free" || row.billed_by);
          return (
            <>
              <button
                type="button"
                className={smallButton}
                onClick={() => {
                  const choice: Record<string, string> = { planCode: row.plan_code ?? "free", interval: row.billing_interval ?? "monthly" };
                  start(
                    {
                      title: `Assign a plan to ${row.name}`,
                      description: "Grants a plan without charging. Not possible while a payment provider is billing them.",
                      confirm: row.slug,
                      submitLabel: "Assign plan",
                      done: "Plan assigned",
                      fields: <AssignFields organization={row} plans={plans} choice={choice} />,
                      run: ({ reason, confirm }) =>
                        platform("PATCH", `admin/subscriptions/${row.id}`, {
                          planCode: choice.planCode,
                          interval: choice.interval,
                          periodEnd: choice.periodEnd || undefined,
                          reason,
                          confirm,
                        }),
                    },
                    reload,
                  );
                }}
              >
                Change plan
              </button>
              {cancellable && row.current_period_end && row.status !== "canceled" && (
                <button type="button" className={smallButton} onClick={() => cancel(true)}>
                  End at period end
                </button>
              )}
              {cancellable && (
                <button type="button" className={smallButton} onClick={() => cancel(false)}>
                  Cancel now
                </button>
              )}
            </>
          );
        }}
      />
      {dialog}
    </>
  );
}

export function Payments() {
  const { start, dialog } = useAction();
  return (
    <>
      <ListSection<Payment>
        path="payments"
        searchLabel="Organization or provider payment ID"
        filters={[
          { key: "status", label: "Status", options: ["succeeded", "failed", "refunded"] },
          { key: "provider", label: "Provider", options: ["stripe", "razorpay"] },
        ]}
        columns={[
          ["Date", (row) => when(row.created_at)],
          ["Organization", (row) => row.organization_name],
          ["Payment", (row) => (<>{row.provider}<span className="block text-xs text-muted-foreground">{row.provider_payment_id}</span></>)],
          ["Amount", (row) => money(row.amount_minor, row.currency)],
          ["Status", (row) => row.status],
          ["Refunds", (row) =>
            row.refunds.length === 0
              ? "—"
              : row.refunds.map((refund) => (
                  <span key={refund.id} className="block text-xs" title={refund.reason ?? undefined}>
                    {money(refund.amountMinor, row.currency)} · {refund.status}
                  </span>
                )),
          ],
        ]}
        actions={(row, reload) => {
          const remaining = row.amount_minor - row.refunds.filter((r) => r.status !== "failed").reduce((sum, r) => sum + r.amountMinor, 0);
          return (
            <>
              {row.refunds
                .filter((refund) => refund.status === "pending" && refund.unanswered)
                .map((refund) => (
                  <button
                    key={refund.id}
                    type="button"
                    className={smallButton}
                    onClick={() =>
                      start(
                        {
                          title: "Resend the unanswered refund",
                          description: `${row.provider} never answered. Resending uses the same key, so it can't be paid twice.`,
                          submitLabel: "Resend",
                          done: "Refund resent",
                          run: () => platform("POST", `admin/refunds/${refund.id}/retry`, {}),
                        },
                        reload,
                      )
                    }
                  >
                    Retry refund
                  </button>
                ))}
              {row.status === "succeeded" && remaining > 0 && (
                <button
                  type="button"
                  className={smallButton}
                  onClick={() => {
                    const amount = { value: (remaining / 100).toFixed(2) };
                    // One key per opened dialog: pressing the button again can't refund twice.
                    const key = crypto.randomUUID();
                    start(
                      {
                        title: `Refund ${row.organization_name}`,
                        description: `Sends money back through ${row.provider}. It can't be undone, and doesn't cancel their plan. Up to ${money(remaining, row.currency)}.`,
                        confirm: row.organization_slug,
                        submitLabel: "Refund",
                        done: "Refund submitted",
                        fields: (
                          <Field label={`Amount (${row.currency})`} htmlFor="refund-amount">
                            <input id="refund-amount" type="number" step="0.01" min="0.01" defaultValue={amount.value} onChange={(event) => (amount.value = event.target.value)} className={inputClass} />
                          </Field>
                        ),
                        run: async ({ reason, confirm }) => {
                          const amountMinor = Math.round(Number(amount.value) * 100);
                          const result = await platform<{ status: string }>(
                            "POST",
                            `admin/payments/${row.id}/refunds`,
                            { amountMinor, reason, confirm },
                            { "idempotency-key": `${key}:${amountMinor}` },
                          );
                          if (result.status === "failed") throw new Error(`${row.provider} refused the refund.`);
                        },
                      },
                      reload,
                    );
                  }}
                >
                  Refund
                </button>
              )}
            </>
          );
        }}
      />
      {dialog}
    </>
  );
}

type Entry = { id: string; action: string; target_type: string; target_id: string | null; actor_email: string | null; created_at: string; metadata: unknown };

export function AuditLog() {
  return (
    <ListSection<Entry>
      path="audit"
      searchLabel="Administrator email or target ID"
      filters={[{ key: "action", label: "Action", options: ["user.", "plan.", "subscription.", "refund.", "impersonation.", "platform.", "organization.", "auth."] }]}
      columns={[
        ["When", (row) => when(row.created_at)],
        ["Who", (row) => row.actor_email ?? "system"],
        ["Action", (row) => row.action],
        ["Target", (row) => (<>{row.target_type}<span className="block text-xs text-muted-foreground">{row.target_id}</span></>)],
        ["Details", (row) => (
          <details>
            <summary className="cursor-pointer text-xs text-primary">Show</summary>
            <pre className="max-w-md overflow-x-auto whitespace-pre-wrap text-xs">{JSON.stringify(row.metadata, null, 2)}</pre>
          </details>
        )],
      ]}
    />
  );
}
