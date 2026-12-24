import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4006),
  INTERNAL_API_TOKEN: z.string().min(32, "INTERNAL_API_TOKEN must contain at least 32 characters"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  // Membership in the requested organization/workspace is checked there on every request.
  AUTH_SERVICE_URL: z.url().default("http://127.0.0.1:4001"),
  KNOWLEDGE_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  KNOWLEDGE_STORAGE_DIR: z.string().min(1).default("./storage/knowledge"),
  KNOWLEDGE_MAX_FILE_BYTES: z.coerce.number().int().positive().default(25 * 1024 * 1024),
  // An empty value in .env means "not set". "mock" needs no key but is not semantic.
  EMBEDDING_PROVIDER: z.preprocess((value) => value || undefined, z.enum(["openai", "mock"]).default("openai")),
  EMBEDDING_MODEL: z.preprocess((value) => value || undefined, z.string().optional()),
  EMBEDDINGS_BASE_URL: z.preprocess((value) => value || undefined, z.url().optional()),
  OPENAI_API_KEY: z.string().trim().optional(),
  AGENT_SERVICE_URL: z.url().default("http://127.0.0.1:4003"),
});

export type Config = z.output<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new Error(`Invalid knowledge service environment:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
