import { API_SCOPES } from "@agentflow/types";
import { z } from "zod";

export const createApiKeySchema = z.object({
  name: z.string().trim().min(3, "Use at least 3 characters.").max(100),
  scopes: z
    .array(z.enum(API_SCOPES))
    .min(1, "Choose at least one scope.")
    .transform((scopes) => [...new Set(scopes)]),
  /** Null: the key never expires. */
  expiresInDays: z.number().int().min(1).max(365).nullable().default(90),
});
