/** What a customer in a given country pays, in minor units. null = sold by the sales team. */
export type PriceList = {
  currency: "USD" | "INR";
  taxName: string | null;
  taxRateBps: number;
  plans: Array<{
    code: string;
    name: string;
    description: string;
    featured: boolean;
    features: string[];
    prices: { monthly: number | null; yearly: number | null };
  }>;
};

export type CurrentPlan = {
  planCode: string;
  planName: string;
  status: "trialing" | "active" | "past_due" | "canceled" | "expired";
  entitlements: Record<string, number>;
};

export type SubscriptionResponse = {
  /** What a paying subscriber is actually charged; null when nothing renews. */
  price: { amountMinor: number; currency: string } | null;
  subscription: {
    organization_id: string;
    plan_code: string;
    billing_interval: "monthly" | "yearly";
    status: "trialing" | "active" | "past_due" | "canceled" | "expired";
    trial_ends_at: string | null;
    cancel_at: string | null;
    current_period_end: string | null;
    /** Set while a payment provider is renewing this subscription. */
    provider: "stripe" | "razorpay" | null;
  };
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/v1/subscriptions${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error?.message ?? "Subscription request failed.");
  }
  if (response.status === 204) return null as T;
  return response.json() as Promise<T>;
}

export const subscriptionApi = {
  current: (organizationId: string) =>
    request<SubscriptionResponse>(`/organizations/${organizationId}`),
  change: (organizationId: string, planCode: string, interval: "monthly" | "yearly") =>
    request(`/organizations/${organizationId}`, {
      method: "POST",
      body: JSON.stringify({ planCode, interval }),
    }),
  cancel: (organizationId: string) =>
    request(`/organizations/${organizationId}/cancel`, { method: "POST", body: "{}" }),
  reactivate: (organizationId: string) =>
    request(`/organizations/${organizationId}/reactivate`, { method: "POST", body: "{}" }),
  checkout: (
    organizationId: string,
    planCode: string,
    interval: "monthly" | "yearly",
    country: string | undefined,
    expectedAmountMinor: number,
  ) =>
    request<
      | { provider: "razorpay"; subscriptionId: string; keyId: string; amountMinor: number; currency: "INR" }
      | { provider: "stripe"; checkoutId: string; checkoutUrl: string; amountMinor: number; currency: "USD" }
    >(`/organizations/${organizationId}/checkout`, {
      method: "POST",
      body: JSON.stringify({ planCode, interval, country, expectedAmountMinor }),
    }),
  verifyRazorpay: (
    organizationId: string,
    subscriptionId: string,
    paymentId: string,
    signature: string,
  ) =>
    request(`/organizations/${organizationId}/payments/razorpay/verify`, {
      method: "POST",
      body: JSON.stringify({ subscriptionId, paymentId, signature }),
    }),
  verifyStripe: (organizationId: string, sessionId: string) =>
    request(`/organizations/${organizationId}/payments/stripe/verify`, {
      method: "POST",
      body: JSON.stringify({ sessionId }),
    }),
  history: (organizationId: string) =>
    request<Array<{ id: string; provider: string; provider_payment_id: string; amount_minor: number; currency: string; status: string; paid_at: string; invoice_id: string | null; invoice_number: string | null }>>(
      `/organizations/${organizationId}/payments`,
    ),
  usage: (organizationId: string) =>
    request<{
      organization_id: string;
      period_start: string;
      period_end: string;
      plan_credits: number;
      plan_credits_used: number;
      purchased_credits: number;
      balance_credits: number;
      low_credit_threshold: number;
    }>(`/organizations/${organizationId}/usage`),
  usageHistory: (organizationId: string) =>
    request<Array<{ id: string; idempotency_key: string; category: string; credits: number; balance_after: number; description: string; created_at: string }>>(
      `/organizations/${organizationId}/usage/history`,
    ),
  plans: (country?: string) => request<PriceList>(country ? `/plans?country=${encodeURIComponent(country)}` : "/plans"),
  entitlements: (organizationId: string) => request<CurrentPlan>(`/organizations/${organizationId}/entitlements`),
  billingDetails: (organizationId: string) =>
    request<{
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
    } | null>(`/organizations/${organizationId}/billing-details`),
  saveBillingDetails: (organizationId: string, details: {
    billingEmail?: string;
    company?: string;
    address?: string;
    taxId?: string;
    countryCode?: string;
    region?: string;
    postalCode?: string;
    timezone?: string;
    locale?: string;
    currency?: "USD" | "INR";
  }) =>
    request(`/organizations/${organizationId}/billing-details`, { method: "PUT", body: JSON.stringify(details) }),
  paymentMethods: (organizationId: string) =>
    request<Array<{ id: string; provider: string; type: string; brand: string | null; last4: string | null; exp_month: number | null; exp_year: number | null; is_default: boolean }>>(`/organizations/${organizationId}/payment-methods`),
  setupStripePaymentMethod: (organizationId: string) =>
    request<{ customerId: string; setupIntentId: string; clientSecret: string }>(`/organizations/${organizationId}/payment-methods/stripe/setup`, { method: "POST", body: "{}" }),
  verifyStripePaymentMethod: (organizationId: string, setupIntentId: string) =>
    request(`/organizations/${organizationId}/payment-methods/stripe/verify`, { method: "POST", body: JSON.stringify({ setupIntentId }) }),
  removePaymentMethod: (organizationId: string, methodId: string) =>
    request<null>(`/organizations/${organizationId}/payment-methods/${methodId}`, { method: "DELETE" }),
  setDefaultPaymentMethod: (organizationId: string, methodId: string) =>
    request(`/organizations/${organizationId}/payment-methods/${methodId}/default`, { method: "POST", body: "{}" }),
  invoiceUrl: (organizationId: string, invoiceId: string) =>
    `/api/v1/subscriptions/organizations/${organizationId}/invoices/${invoiceId}/download`,
};
