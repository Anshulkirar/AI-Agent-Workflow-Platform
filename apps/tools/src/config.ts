import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4005),
  INTERNAL_API_TOKEN: z.string().min(32, "INTERNAL_API_TOKEN must contain at least 32 characters"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  // Membership in the requested organization/workspace is checked there on every request.
  AUTH_SERVICE_URL: z.url().default("http://127.0.0.1:4001"),
  TOOLS_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  TOOL_CREDENTIALS_KEY: z
    .string()
    .min(32, "TOOL_CREDENTIALS_KEY must contain at least 32 characters"),
  AGENT_SERVICE_URL: z.url().default("http://127.0.0.1:4003"),
});

export type Config = z.output<typeof envSchema>;
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success)
    throw new Error(
      `Invalid tools service environment:\n${z.prettifyError(result.error)}`,
    );
  return result.data;
}
