"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { formatMoney } from "@/lib/regional";
import { subscriptionApi, type PriceList } from "@/lib/subscriptions";
import { SectionHeader } from "./SectionHeader";

export function Pricing() {
  const [yearly, setYearly] = useState(true);
  const [country, setCountry] = useState<"US" | "IN">("US");
  const [list, setList] = useState<PriceList | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setFailed(false);
    subscriptionApi.plans(country === "IN" ? "IN" : undefined).then(
      (value) => live && setList(value),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [country, attempt]);

  // The best saving any plan offers for paying yearly, from the prices themselves.
  const saving = Math.max(
    0,
    ...(list?.plans ?? []).map(({ prices }) =>
      prices.monthly && prices.yearly !== null ? Math.round((1 - prices.yearly / (prices.monthly * 12)) * 100) : 0,
    ),
  );
  const money = (minor: number) => formatMoney(minor, list!.currency, list!.currency === "INR" ? "en-IN" : "en-US");

  return (
    <section id="pricing" className="scroll-mt-20 py-20 sm:py-24">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <SectionHeader
          eyebrow="Pricing"
          title="Simple pricing that scales with you"
          description="Start free. Upgrade when your agents are ready for more."
        />

        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          <div role="radiogroup" aria-label="Billing period" className="inline-flex rounded-xl border border-border bg-muted p-1">
            {[
              { label: "Monthly", value: false },
              { label: "Yearly", value: true },
            ].map((option) => (
              <button
                key={option.label}
                type="button"
                role="radio"
                aria-checked={yearly === option.value}
                onClick={() => setYearly(option.value)}
                className={cn(
                  "flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-all",
                  yearly === option.value
                    ? "bg-card text-foreground shadow-sm ring-1 ring-border"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {option.label}
                {option.value && saving > 0 && (
                  <span className="rounded-md bg-success-soft px-1.5 py-0.5 text-[10px] font-bold text-success">
                    −{saving}%
                  </span>
                )}
              </button>
            ))}
          </div>
          <select
            aria-label="Currency"
            value={country}
            onChange={(event) => setCountry(event.target.value as "US" | "IN")}
            className="rounded-xl border border-border bg-card px-3 py-2 text-sm font-semibold"
          >
            <option value="US">USD</option>
            <option value="IN">INR (India)</option>
          </select>
        </div>

        {failed && (
          <p role="alert" className="mt-12 text-center text-sm text-muted-foreground">
            Pricing could not be loaded.{" "}
            <button type="button" className="font-semibold text-primary underline" onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </button>
          </p>
        )}
        {!failed && !list && <p className="mt-12 text-center text-sm text-muted-foreground">Loading pricing…</p>}

        <div className="mt-12 grid grid-cols-1 items-start gap-6 lg:grid-cols-3">
          {!failed && list?.plans.map((plan) => {
            const amount = yearly ? plan.prices.yearly : plan.prices.monthly;

            return (
              <article
                key={plan.code}
                className={cn(
                  "relative rounded-2xl border bg-card p-7 transition-all duration-300 hover:-translate-y-1",
                  plan.featured
                    ? "border-primary shadow-2xl shadow-primary/20 lg:-mt-4 lg:pb-10"
                    : "border-border hover:shadow-xl hover:shadow-primary/5",
                )}
              >
                {plan.featured && (
                  <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-primary px-3 py-1 text-[11px] font-bold text-primary-foreground shadow-lg shadow-primary/30">
                    Most popular
                  </span>
                )}
                <h3 className="text-lg font-semibold">{plan.name}</h3>
                <p className="mt-1.5 text-sm text-muted-foreground">{plan.description}</p>
                <p className="mt-6 flex items-baseline gap-1">
                  <span className="text-4xl font-extrabold tracking-tight">{amount === null ? "Custom" : money(amount)}</span>
                  {amount !== null && <span className="text-sm text-muted-foreground">/ {yearly ? "year" : "month"}</span>}
                </p>
                {amount !== null && amount > 0 && (
                  <p className="mt-1 min-h-4 text-xs text-muted-foreground">
                    {[yearly && `${money(Math.round(amount / 12))} a month, billed yearly`, list.taxRateBps > 0 && `includes ${list.taxName}`]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                )}
                <Link
                  href="/signup"
                  className={buttonVariants({
                    variant: plan.featured ? "primary" : "secondary",
                    className: "mt-6 w-full",
                  })}
                >
                  {amount === null ? "Contact sales" : amount === 0 ? "Start for free" : `Choose ${plan.name}`}
                </Link>
                <ul className="mt-7 space-y-3">
                  {plan.features.map((feature) => (
                    <li key={feature} className="flex items-start gap-2.5 text-sm">
                      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary-soft-foreground">
                        <Check className="size-3" strokeWidth={3} />
                      </span>
                      {feature}
                    </li>
                  ))}
                </ul>
              </article>
            );
          })}
        </div>
      </div>
    </section>
  );
}
