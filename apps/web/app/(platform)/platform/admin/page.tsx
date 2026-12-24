"use client";

import { useEffect, useState } from "react";

type Overview = {
  users: { total: number; suspended: number };
  organizations: number;
  subscriptions: { active: number; freeCustomers: number; paidCustomers: number };
  revenue: { mrrMinor: number; arrMinor: number };
  payments: { count: number; succeededAmountMinor: number; failedAttempts: number };
  usage: { ledgerRows: number; creditsDeducted: number };
  systemHealth: { authDb: "ok" | "unreachable"; gateway: "ok" | "degraded" | "unreachable" };
};

async function platformGet(path: string) {
  const response = await fetch(`/api/v1/platform/admin/${path}`, { cache: "no-store" });
  if (!response.ok) throw new Error(response.status === 403 ? "Platform administrator access required." : "Platform administration unavailable.");
  return response.json();
}

async function platformPatch(path: string, body: unknown) {
  const response = await fetch(`/api/v1/platform/admin/${path}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("Platform update failed.");
  return response.json();
}

function money(minor: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(minor / 100);
}

export default function PlatformAdminPage() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [users, setUsers] = useState<Array<{ id: string; email: string; name: string; suspended_at: string | null }>>([]);
  const [organizations, setOrganizations] = useState<Array<{ id: string; name: string; plan_code: string; status: string }>>([]);
  const [plans, setPlans] = useState<Array<{ code: string; name: string; active: boolean; monthly_cents: number | null }>>([]);
  const [auditLogs, setAuditLogs] = useState<Array<{ id: string; action: string; target_type: string; target_id: string | null; actor_email: string | null; created_at: string }>>([]);

  useEffect(() => {
    Promise.all([platformGet("overview"), platformGet("users"), platformGet("organizations"), platformGet("plans"), platformGet("audit")])
      .then(([metrics, customerRows, organizationRows, planRows, logs]) => {
        setOverview(metrics as Overview);
        setUsers(customerRows);
        setOrganizations(organizationRows);
        setPlans(planRows);
        setAuditLogs(logs);
      })
      .catch((caught) => setError(caught instanceof Error ? caught.message : "Failed to load platform data."));
  }, []);

  if (error) return <div className="mx-auto max-w-6xl text-sm text-danger">{error}</div>;
  if (!overview) return <div className="mx-auto max-w-6xl text-sm text-muted-foreground">Loading platform administration…</div>;

  const cards = [
    ["Users", overview.users.total.toLocaleString()],
    ["Organizations", overview.organizations.toLocaleString()],
    ["Active subscriptions", overview.subscriptions.active.toLocaleString()],
    ["Free customers", overview.subscriptions.freeCustomers.toLocaleString()],
    ["Paid customers", overview.subscriptions.paidCustomers.toLocaleString()],
    ["MRR", money(overview.revenue.mrrMinor)],
    ["ARR", money(overview.revenue.arrMinor)],
    ["Payments", overview.payments.count.toLocaleString()],
    ["Failed payment attempts", overview.payments.failedAttempts.toLocaleString()],
    ["Credits deducted", overview.usage.creditsDeducted.toLocaleString()],
  ];

  return (
    <div className="mx-auto max-w-6xl space-y-8">
      <header>
        <h1 className="text-2xl font-bold tracking-tight">Platform administration</h1>
        <p className="mt-1 text-sm text-muted-foreground">Cross-tenant SaaS operations and system status.</p>
      </header>
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        {cards.map(([label, value]) => (
          <article key={label} className="rounded-xl border border-border bg-card p-4">
            <p className="text-xs text-muted-foreground">{label}</p>
            <p className="mt-2 text-xl font-bold tabular-nums">{value}</p>
          </article>
        ))}
      </section>
      <section className="grid gap-4 md:grid-cols-3">
        <HealthCard label="Auth database" value={overview.systemHealth.authDb} />
        <HealthCard label="API gateway" value={overview.systemHealth.gateway} />
        <HealthCard label="Suspended users" value={overview.users.suspended.toLocaleString()} />
      </section>
      <section className="rounded-xl border border-border bg-card p-4">
        <h2 className="text-lg font-semibold">Customers</h2>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr className="text-xs text-muted-foreground"><th>Email</th><th>Name</th><th>Status</th><th>Action</th></tr></thead>
            <tbody>{users.map((user) => <tr key={user.id} className="border-t border-border"><td className="py-2">{user.email}</td><td>{user.name}</td><td>{user.suspended_at ? "Suspended" : "Active"}</td><td><button
              type="button"
              className="text-xs font-semibold text-primary"
              onClick={async () => {
                await platformPatch(`users/${user.id}`, { suspended: !user.suspended_at });
                setUsers((rows) => rows.map((row) => row.id === user.id ? { ...row, suspended_at: row.suspended_at ? null : new Date().toISOString() } : row));
              }}
            >{user.suspended_at ? "Reactivate" : "Suspend"}</button></td></tr>)}</tbody>
          </table>
        </div>
      </section>
      <section className="rounded-xl border border-border bg-card p-4">
        <h2 className="text-lg font-semibold">Organizations & subscriptions</h2>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr className="text-xs text-muted-foreground"><th>Organization</th><th>Plan</th><th>Status</th><th>Action</th></tr></thead>
            <tbody>{organizations.map((organization) => <tr key={organization.id} className="border-t border-border"><td className="py-2">{organization.name}</td><td>{organization.plan_code ?? "—"}</td><td>{organization.status ?? "—"}</td><td>
              <button type="button" className="text-xs font-semibold text-primary" onClick={async () => {
                const status = organization.status === "canceled" ? "active" : "canceled";
                await platformPatch(`subscriptions/${organization.id}`, { status });
                setOrganizations((rows) => rows.map((row) => row.id === organization.id ? { ...row, status } : row));
              }}>{organization.status === "canceled" ? "Activate" : "Cancel"}</button>
            </td></tr>)}</tbody>
          </table>
        </div>
      </section>
      <section className="grid gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-border bg-card p-4">
          <h2 className="text-lg font-semibold">Plans</h2>
          <div className="mt-3 space-y-2">
            {plans.map((plan) => (
              <div key={plan.code} className="flex items-center justify-between rounded-lg border border-border p-3 text-sm">
                <span>{plan.name} · {plan.monthly_cents === null ? "Custom" : money(plan.monthly_cents)}</span>
                <button type="button" className="text-xs font-semibold text-primary" onClick={async () => {
                  await platformPatch(`plans/${plan.code}`, { active: !plan.active });
                  setPlans((rows) => rows.map((row) => row.code === plan.code ? { ...row, active: !row.active } : row));
                }}>{plan.active ? "Disable" : "Enable"}</button>
              </div>
            ))}
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <h2 className="text-lg font-semibold">Audit logs</h2>
          <div className="mt-3 max-h-80 space-y-2 overflow-auto">
            {auditLogs.map((log) => (
              <p key={log.id} className="text-xs text-muted-foreground">{new Date(log.created_at).toLocaleString()} · {log.actor_email ?? "system"} · {log.action} · {log.target_type}{log.target_id ? `/${log.target_id}` : ""}</p>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}

function HealthCard({ label, value }: { label: string; value: string }) {
  return (
    <article className="rounded-xl border border-border bg-card p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-2 font-semibold">{value}</p>
    </article>
  );
}
