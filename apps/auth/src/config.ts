import { z } from "zod";

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    // Loopback by default; containers set HOST=0.0.0.0 so the gateway can reach the service.
    HOST: z.string().min(1).default("127.0.0.1"),
    PORT: z.coerce.number().int().min(1).max(65_535).default(4001),
    INTERNAL_API_TOKEN: z.string().min(32, "INTERNAL_API_TOKEN must contain at least 32 characters"),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),

    // Encrypts authenticator secrets at rest. Changing it locks out everyone who has 2FA on.
    TOTP_ENCRYPTION_KEY: z.string().min(32, "TOTP_ENCRYPTION_KEY must contain at least 32 characters"),
    AUTH_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    BOOTSTRAP_ADMIN_EMAIL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.email().optional(),
    ),
    GATEWAY_SERVICE_URL: z.url().default("http://127.0.0.1:4000"),
    PLATFORM_ADMIN_BOOTSTRAP_TOKEN: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(32).optional(),
    ),

    // Unset means "Secure in production only" (resolved below).
    COOKIE_SECURE: z.stringbool().optional(),
    // "Remember me" sessions vs. sessions that end when the browser closes.
    SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    SESSION_SHORT_TTL_HOURS: z.coerce.number().int().min(1).max(72).default(12),

    // Attempts allowed per window before answering 429.
    LOGIN_RATE_LIMIT: z.coerce.number().int().min(1).default(10),
    REGISTER_RATE_LIMIT: z.coerce.number().int().min(1).default(10),

    RAZORPAY_KEY_ID: z.string().optional(),
    RAZORPAY_KEY_SECRET: z.string().optional(),
    RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
    RAZORPAY_INR_PER_USD: z
      .string()
      .regex(/^(0|[1-9]\d*)(\.\d{1,6})?$/, "Razorpay FX rate must be a non-negative decimal.")
      .optional(),
    STRIPE_SECRET_KEY: z.string().optional(),
    STRIPE_WEBHOOK_SECRET: z.string().optional(),
    STRIPE_SUCCESS_URL: z.url().optional(),
    STRIPE_CANCEL_URL: z.url().optional(),
    EMAIL_PROVIDER: z.enum(["console", "resend", "sendgrid"]).default("console"),
    EMAIL_FROM: z.email().default("notifications@agentflow.local"),
    RESEND_API_KEY: z.string().optional(),
    SENDGRID_API_KEY: z.string().optional(),
    APP_URL: z.url().default("http://localhost:3000"),
  })
  .transform((env) => ({
    ...env,
    COOKIE_SECURE: env.COOKIE_SECURE ?? env.NODE_ENV === "production",
  }));

export type Config = z.output<typeof envSchema>;

/** Parses the environment once at startup; throws with every problem listed if it is invalid. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new Error(`Invalid auth service environment:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
