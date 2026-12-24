export function formatMoney(minorUnits: number, currency = "USD", locale = "en-US") {
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(minorUnits / 100);
}

export function formatRegionalDate(
  iso: string | Date,
  locale = "en-US",
  timeZone = "UTC",
) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  }).format(typeof iso === "string" ? new Date(iso) : iso);
}

export function defaultRegion(countryCode?: string) {
  if (countryCode?.toUpperCase() === "IN") {
    return { currency: "INR", locale: "en-IN", timezone: "Asia/Kolkata" };
  }
  return { currency: "USD", locale: "en-US", timezone: "UTC" };
}
