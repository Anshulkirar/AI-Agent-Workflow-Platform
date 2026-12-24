/* Removes secrets from anything about to be logged or reported. No dependencies: the browser uses it too. */

const HIDDEN = "[redacted]";
// Keys whose value is a secret. Token *counts* (inputTokens, maxTokens) are not matched.
const SECRET_KEY = /pass(word|wd)?$|secret|credential|authorization|cookie|api[-_]?key|private[-_]?key|encryption[-_]?key|(^|[-_])token$|(session|access|refresh|reset|invite|internal|bearer|metrics|auth)[-_]?token|^dsn$|totp|recovery[-_]?codes?/i;

const PATTERNS: [RegExp, string][] = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  // user:password@host in database, Redis and HTTP URLs.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]*:[^/\s@]+@/gi, `$1${HIDDEN}@`],
  // Provider API keys (Anthropic, OpenAI, Stripe, Razorpay, Resend, SendGrid) and webhook secrets.
  [/\b(sk|rk|pk|whsec|rzp|re)[-_][A-Za-z0-9_-]{16,}/g, HIDDEN],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, HIDDEN],
  // JSON web tokens.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, HIDDEN],
  // ?token=... and #token=... in links, and password=... in connection strings.
  [/\b(token|password|secret|api_?key|code|signature)=[^&\s"']+/gi, `$1=${HIDDEN}`],
  // Invitation links carry the token in the path.
  [/(\/invite\/)[A-Za-z0-9_-]{16,}/g, `$1${HIDDEN}`],
];

export function scrubText(text: string): string {
  return PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

/** A copy with secret keys hidden and secret-looking text removed, at any depth. */
export function scrub<T>(value: T, depth = 0, seen = new WeakSet<object>()): T {
  if (typeof value === "string") return scrubText(value) as T;
  if (!value || typeof value !== "object") return value;
  if (depth > 8 || seen.has(value)) return "[truncated]" as T;
  // Dates, buffers and class instances such as requests are left to their own serializers.
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value;
  seen.add(value);
  const copy = Array.isArray(value)
    ? value.map((item) => scrub(item, depth + 1, seen))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) && item != null ? HIDDEN : scrub(item, depth + 1, seen)]));
  seen.delete(value);
  return copy as T;
}
