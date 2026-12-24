"use client";

import { useEffect, useState } from "react";
import { CreditCard, Sparkles } from "lucide-react";
import { useOrganization } from "@/lib/organizations/context";
import { subscriptionApi, type PriceList, type SubscriptionResponse } from "@/lib/subscriptions";
import { openRazorpayCheckout } from "@/lib/razorpay";
import { toast } from "@/lib/toast";
import { buttonVariants } from "@/components/ui/button";
import { Dialog } from "@/components/ui/Dialog";
import { inputClass } from "@/components/ui/Field";
import { Section, SettingsHeader } from "./SettingsKit";
import { defaultRegion, formatMoney, formatRegionalDate } from "@/lib/regional";

type Subscription = SubscriptionResponse["subscription"];

type Usage = {
  plan_credits: number;
  purchased_credits: number;
  balance_credits: number;
  low_credit_threshold: number;
  period_start: string;
  period_end: string;
};

type Payment = {
  id: string;
  provider: string;
  provider_payment_id: string;
  amount_minor: number;
  currency: string;
  status: string;
  paid_at: string;
  invoice_id: string | null;
  invoice_number: string | null;
};

type PaymentMethod = {
  id: string;
  provider: string;
  type: string;
  brand: string | null;
  last4: string | null;
  exp_month: number | null;
  exp_year: number | null;
  is_default: boolean;
};

type BillingDetails = {
  billing_email: string | null;
  company: string;
  address: string;
  tax_id: string;
  country_code: string | null;
  region: string;
  postal_code: string;
  timezone: string;
  locale: string;
  currency: string;
} | null;

const money = (minor: number | null | undefined, currency = "USD", locale?: string) =>
  minor === null || minor === undefined ? "Custom" : formatMoney(minor, currency, locale);

export function BillingSettings() {
  const { organization } = useOrganization();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [priceList, setPriceList] = useState<PriceList | null>(null);
  const [price, setPrice] = useState<SubscriptionResponse["price"]>(null);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [details, setDetails] = useState<BillingDetails>(null);
  const [plansOpen, setPlansOpen] = useState(false);
  const [detailsDraft, setDetailsDraft] = useState({
    billingEmail: "",
    company: "",
    address: "",
    taxId: "",
    countryCode: "",
    region: "",
    postalCode: "",
    timezone: "UTC",
    locale: "en-US",
    currency: "USD" as "USD" | "INR",
  });

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const [current, usageRow, history, methodRows, detailRow] = await Promise.all([
        subscriptionApi.current(organization.id),
        subscriptionApi.usage(organization.id),
        subscriptionApi.history(organization.id),
        subscriptionApi.paymentMethods(organization.id),
        subscriptionApi.billingDetails(organization.id),
      ]);
      // Priced for the saved billing country, which is also what checkout is sent.
      setPriceList(await subscriptionApi.plans(detailRow?.country_code?.trim() || undefined));
      setPrice(current.price);
      setSubscription(current.subscription);
      setUsage(usageRow);
      setPayments(history);
      setMethods(methodRows);
      setDetails(detailRow);
      setDetailsDraft({
        billingEmail: detailRow?.billing_email ?? "",
        company: detailRow?.company ?? "",
        address: detailRow?.address ?? "",
        taxId: detailRow?.tax_id ?? "",
        countryCode: detailRow?.country_code ?? "",
        region: detailRow?.region ?? "",
        postalCode: detailRow?.postal_code ?? "",
        timezone: detailRow?.timezone ?? "UTC",
        locale: detailRow?.locale ?? "en-US",
        currency: (detailRow?.currency === "INR" ? "INR" : "USD") as "USD" | "INR",
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load billing.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [organization.id]);

  // The provider confirms a payment by webhook, usually moments after sending the customer back.
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("payment") !== "success") return;
    setConfirming(true);
    window.history.replaceState(null, "", window.location.pathname);
  }, []);
  useEffect(() => {
    if (!confirming) return;
    let attempts = 0;
    const timer = window.setInterval(async () => {
      attempts += 1;
      const [current, history, usageRow] = await Promise.all([
        subscriptionApi.current(organization.id),
        subscriptionApi.history(organization.id),
        subscriptionApi.usage(organization.id),
      ]).catch(() => [null, null, null] as const);
      if (current && history && usageRow) {
        setSubscription(current.subscription);
        setPrice(current.price);
        setPayments(history);
        setUsage(usageRow);
      }
      if (attempts >= 10) setConfirming(false);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [confirming, organization.id]);

  const act = async (action: (organizationId: string) => Promise<unknown>, failure: string) => {
    try {
      await action(organization.id);
      await load();
    } catch (caught) {
      toast({ tone: "error", title: failure, description: caught instanceof Error ? caught.message : undefined });
    }
  };
  const date = (value: string) => formatRegionalDate(value, detailsDraft.locale, detailsDraft.timezone);

  const saveDetails = async () => {
    try {
      await subscriptionApi.saveBillingDetails(organization.id, detailsDraft);
      await load();
      toast({ title: "Billing details saved" });
    } catch (caught) {
      toast({ tone: "error", title: "Save failed", description: caught instanceof Error ? caught.message : undefined });
    }
  };

  if (loading) return <div className="text-sm text-muted-foreground">Loading billing & usage…</div>;
  if (error) return (
    <div className="rounded-xl border border-danger/30 bg-danger-soft p-4 text-sm text-danger">
      <p className="font-semibold">Unable to load billing</p>
      <p className="mt-1">{error}</p>
      <button type="button" className={`${buttonVariants({ variant: "secondary", size: "sm" })} mt-3`} onClick={() => void load()}>Retry</button>
    </div>
  );

  const currentPlan = priceList?.plans.find((plan) => plan.code === subscription?.plan_code);
  const listAmount = currentPlan?.prices[subscription?.billing_interval ?? "monthly"];

  return (
    <>
      <SettingsHeader
        title="Billing & usage"
        description={`Billing for ${organization.name}.`}
        actions={<button type="button" className={buttonVariants()} onClick={() => setPlansOpen(true)}><Sparkles size={16} />Change plan</button>}
      />

      <section className="rounded-2xl border border-primary/30 bg-card p-5">
        <p className="text-xs font-semibold uppercase tracking-wider text-primary">Current plan</p>
        <div className="mt-2 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 className="text-2xl font-bold">{currentPlan?.name ?? subscription?.plan_code ?? "No plan"}</h2>
            <p className="text-sm text-muted-foreground">{currentPlan?.description}</p>
          </div>
          <div className="text-right">
            <p className="text-2xl font-bold">{price ? money(price.amountMinor, price.currency, detailsDraft.locale) : money(listAmount, priceList?.currency, detailsDraft.locale)}</p>
            <p className="text-xs text-muted-foreground">{subscription?.status} · {subscription?.billing_interval}</p>
          </div>
        </div>
        {confirming && <p role="status" className="mt-3 text-sm text-muted-foreground">Waiting for the payment provider to confirm your payment. This page updates by itself.</p>}
        {subscription?.status === "past_due" && <p role="alert" className="mt-3 text-sm font-medium text-danger">The last payment failed. Your provider will retry; to pay with another method now, choose your plan again.</p>}
        {subscription?.status === "expired" && <p className="mt-3 text-sm text-amber-600">This subscription has ended. You are on the Free plan's limits.</p>}
        {subscription?.cancel_at && subscription.status === "canceled" && <p className="mt-3 text-sm text-amber-600">Cancels on {date(subscription.cancel_at)}. You keep this plan until then.</p>}
        {subscription?.status === "active" && subscription.provider && subscription.current_period_end && <p className="mt-3 text-sm text-muted-foreground">Renews on {date(subscription.current_period_end)}.</p>}
        {subscription && subscription.plan_code !== "free" && subscription.status !== "expired" && (
          subscription.status === "canceled" ? (
            subscription.provider !== "razorpay" && <button type="button" className={`${buttonVariants({ variant: "secondary", size: "sm" })} mt-4`} onClick={() => void act(subscriptionApi.reactivate, "Could not reactivate")}>Reactivate subscription</button>
          ) : (
            <button type="button" className={`${buttonVariants({ variant: "secondary", size: "sm" })} mt-4`} onClick={() => void act(subscriptionApi.cancel, "Could not cancel")}>Cancel subscription</button>
          )
        )}
      </section>

      <Section title="Usage & credits" description={usage ? `Period ${formatRegionalDate(usage.period_start, detailsDraft.locale, detailsDraft.timezone)} – ${formatRegionalDate(usage.period_end, detailsDraft.locale, detailsDraft.timezone)}` : undefined}>
        {usage ? (
          <div className="grid gap-4 sm:grid-cols-3">
            <Metric label="Remaining credits" value={usage.balance_credits.toLocaleString()} warning={usage.balance_credits <= usage.low_credit_threshold} />
            <Metric label="Plan credits" value={usage.plan_credits.toLocaleString()} />
            <Metric label="Purchased credits" value={usage.purchased_credits.toLocaleString()} />
          </div>
        ) : <EmptyText text="No usage account is available." />}
      </Section>

      <Section title="Payment methods">
        {methods.length ? (
          <div className="space-y-2">
            {methods.map((method) => (
              <div key={method.id} className="flex items-center justify-between gap-3 rounded-xl border border-border p-3">
                <div className="flex items-center gap-3"><CreditCard size={18} /><div><p className="text-sm font-medium">{method.brand ?? method.provider} •••• {method.last4 ?? "—"}</p><p className="text-xs text-muted-foreground">{method.provider}{method.is_default ? " · default" : ""}</p></div></div>
                <button type="button" className="text-xs font-semibold text-danger" onClick={async () => { await subscriptionApi.removePaymentMethod(organization.id, method.id); await load(); }}>Remove</button>
              </div>
            ))}
          </div>
        ) : <EmptyText text="No saved payment methods." />}
        <StripeSetupButton organizationId={organization.id} />
      </Section>

      <Section title="Payment history & invoices">
        {payments.length ? (
          <div className="divide-y divide-border">
            {payments.map((payment) => (
              <div key={payment.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                <div><p className="font-medium">{payment.invoice_number ?? payment.provider_payment_id ?? "Payment"}</p><p className="text-xs text-muted-foreground">{payment.provider} · <span className={payment.status === "failed" ? "text-danger" : undefined}>{payment.status}</span>{payment.paid_at ? ` · ${date(payment.paid_at)}` : ""}</p></div>
                <div className="flex items-center gap-3"><span className="font-semibold">{formatMoney(payment.amount_minor, payment.currency, detailsDraft.locale)}</span>{payment.invoice_id && <a className="text-xs font-semibold text-primary" href={subscriptionApi.invoiceUrl(organization.id, payment.invoice_id)}>Download</a>}</div>
              </div>
            ))}
          </div>
        ) : <EmptyText text="No payments yet." />}
      </Section>

      <Section title="Billing details" description="Used on invoices.">
        <div className="grid gap-4 sm:grid-cols-2">
          <LabeledInput label="Billing email" value={detailsDraft.billingEmail} onChange={(value) => setDetailsDraft((draft) => ({ ...draft, billingEmail: value }))} />
          <LabeledInput label="Company" value={detailsDraft.company} onChange={(value) => setDetailsDraft((draft) => ({ ...draft, company: value }))} />
          <LabeledInput label="Address" value={detailsDraft.address} onChange={(value) => setDetailsDraft((draft) => ({ ...draft, address: value }))} />
          <LabeledInput label="Tax ID" value={detailsDraft.taxId} onChange={(value) => setDetailsDraft((draft) => ({ ...draft, taxId: value }))} />
          <LabeledInput label="Country (ISO 2-letter)" value={detailsDraft.countryCode} onChange={(value) => {
            const countryCode = value.toUpperCase().slice(0, 2);
            const regional = defaultRegion(countryCode);
            setDetailsDraft((draft) => ({ ...draft, countryCode, currency: regional.currency as "USD" | "INR", locale: regional.locale, timezone: regional.timezone }));
          }} />
          <LabeledInput label="State / region" value={detailsDraft.region} onChange={(value) => setDetailsDraft((draft) => ({ ...draft, region: value }))} />
          <LabeledInput label="Postal code" value={detailsDraft.postalCode} onChange={(value) => setDetailsDraft((draft) => ({ ...draft, postalCode: value }))} />
          <LabeledInput label="Timezone" value={detailsDraft.timezone} onChange={(value) => setDetailsDraft((draft) => ({ ...draft, timezone: value }))} />
          <LabeledInput label="Locale" value={detailsDraft.locale} onChange={(value) => setDetailsDraft((draft) => ({ ...draft, locale: value }))} />
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          Regional settings use: {detailsDraft.currency} · {detailsDraft.locale} · {detailsDraft.timezone}.
        </p>
        <button type="button" className={`${buttonVariants({ size: "sm" })} mt-4`} onClick={() => void saveDetails()}>Save billing details</button>
      </Section>

      {plansOpen && priceList && <PlanPicker billing={details} onPaid={() => setConfirming(true)} priceList={priceList} subscription={subscription} organizationId={organization.id} open={plansOpen} onOpenChange={setPlansOpen} onChanged={load} />}
    </>
  );
}

function Metric({ label, value, warning }: { label: string; value: string; warning?: boolean }) {
  return <div className="rounded-xl border border-border p-4"><p className="text-xs text-muted-foreground">{label}</p><p className={`mt-1 text-xl font-bold ${warning ? "text-amber-600" : ""}`}>{value}</p></div>;
}

function EmptyText({ text }: { text: string }) {
  return <p className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">{text}</p>;
}

function LabeledInput({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <label className="text-xs font-semibold text-muted-foreground">{label}<input value={value} onChange={(event) => onChange(event.target.value)} className={`${inputClass} mt-1`} /></label>;
}

function StripeSetupButton({ organizationId }: { organizationId: string }) {
  const [saving, setSaving] = useState(false);
  return <button type="button" disabled={saving} className={`${buttonVariants({ variant: "secondary", size: "sm" })} mt-4`} onClick={async () => {
    setSaving(true);
    try {
      await subscriptionApi.setupStripePaymentMethod(organizationId);
      toast({ tone: "info", title: "Secure Stripe setup", description: "Hosted payment-method setup is configured server-side; embedded confirmation requires the Stripe.js client." });
    } catch (caught) {
      toast({ tone: "error", title: "Payment-method setup failed", description: caught instanceof Error ? caught.message : undefined });
    } finally {
      setSaving(false);
    }
  }}>Add Stripe payment method</button>;
}

function PlanPicker({ billing, onPaid, priceList, subscription, organizationId, open, onOpenChange, onChanged }: {
  billing: BillingDetails; onPaid: () => void;
  priceList: PriceList; subscription: Subscription | null; organizationId: string; open: boolean; onOpenChange: (open: boolean) => void; onChanged: () => Promise<void>;
}) {
  const [interval, setInterval] = useState(subscription?.billing_interval ?? "monthly");
  const { plans, currency } = priceList;
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Choose a plan" className="max-w-5xl!">
      <div className="mb-4 flex gap-2">{(["monthly", "yearly"] as const).map((value) => <button key={value} type="button" className={`${buttonVariants({ variant: interval === value ? "primary" : "secondary", size: "sm" })}`} onClick={() => setInterval(value)}>{value}</button>)}</div>
      <div className="grid gap-3 md:grid-cols-5">
        {plans.map((plan) => {
          const amount = plan.prices[interval];
          const live = subscription?.status === "active" || subscription?.status === "trialing";
          const current = plan.code === subscription?.plan_code && (live || plan.code === "free");
          // Plans arrive in rank order. Anything but free or a downgrade has to be paid for first.
          const rank = (code?: string) => plans.findIndex((candidate) => candidate.code === code);
          const needsPayment = plan.code !== "free" && plan.code !== "enterprise" && (!live || rank(plan.code) >= rank(subscription?.plan_code));
          return <article key={plan.code} className="flex flex-col rounded-xl border border-border p-4"><h3 className="font-semibold">{plan.name}</h3><p className="mt-2 text-lg font-bold">{money(amount, currency, billing?.locale)}{amount !== null && <span className="text-xs font-normal text-muted-foreground"> / {interval === "yearly" ? "year" : "month"}</span>}</p>{priceList.taxRateBps > 0 && <p className="text-xs text-muted-foreground">includes {priceList.taxName}</p>}<p className="mt-2 flex-1 text-xs text-muted-foreground">{plan.description}</p><button type="button" disabled={current} className={`${buttonVariants({ variant: "secondary", size: "sm" })} mt-4 w-full`} onClick={async () => {
            try {
              if (needsPayment) {
                // The saved billing country decides the provider and tax.
                const country = billing?.country_code?.trim() || undefined;
                const checkout = await subscriptionApi.checkout(organizationId, plan.code, interval, country, amount!);
                if (checkout.provider === "stripe") return window.location.assign(checkout.checkoutUrl);
                onOpenChange(false);
                await openRazorpayCheckout({
                  keyId: checkout.keyId,
                  subscriptionId: checkout.subscriptionId,
                  description: `${plan.name} (${interval})`,
                  onPaid: (paymentId, signature) =>
                    void subscriptionApi.verifyRazorpay(organizationId, checkout.subscriptionId, paymentId, signature)
                      .then(onPaid, (caught) => toast({ tone: "error", title: "Payment could not be verified", description: caught instanceof Error ? caught.message : undefined })),
                });
                return;
              }
              await subscriptionApi.change(organizationId, plan.code, interval);
              await onChanged();
              onOpenChange(false);
            } catch (caught) {
              toast({ tone: "error", title: "Plan change failed", description: caught instanceof Error ? caught.message : undefined });
            }
          }}>{current ? "Current" : "Choose"}</button></article>;
        })}
      </div>
    </Dialog>
  );
}
