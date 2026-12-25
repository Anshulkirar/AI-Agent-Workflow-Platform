import { createHash, randomBytes } from "node:crypto";
import { withTransaction, type Pool } from "@agentflow/db";
import { can, type CreatedApiKey, type TenantScope } from "@agentflow/types";
import type { z } from "zod";
import { AppError } from "../../errors.js";
import { resolveMembership, lockOrganization } from "../organizations/organizations.repository.js";
import * as repository from "./api-keys.repository.js";
import type { createApiKeySchema } from "./api-keys.schemas.js";

const MAX_ACTIVE_KEYS = 50;
// "af_live_" + 32 random bytes (256 bits) as 43 base64url characters.
const KEY_PATTERN = /^af_live_[A-Za-z0-9_-]{43}$/;

// As for session tokens: the secret is unguessable, so a plain SHA-256 is safe and can be looked up.
const hashKey = (secret: string) => createHash("sha256").update(secret).digest();

const notFound = (what: string) => new AppError(404, "NOT_FOUND", `${what} not found.`);

export function createApiKeysService(db: Pool) {
  /** Non-members (and wrong or archived workspaces) get 404; members without the permission 403. */
  async function authorize(userId: string, scope: TenantScope) {
    const membership = await resolveMembership(db, userId, scope.organizationId, scope.workspaceId);
    if (!membership) throw notFound("Workspace");
    if (!can(membership.role, "api_keys:manage")) {
      throw new AppError(403, "FORBIDDEN", "You do not have permission to manage API keys.");
    }
  }

  return {
    async list(userId: string, scope: TenantScope) {
      await authorize(userId, scope);
      return repository.list(db, scope);
    },

    async create(userId: string, scope: TenantScope, input: z.output<typeof createApiKeySchema>): Promise<CreatedApiKey> {
      await authorize(userId, scope);
      const secret = `af_live_${randomBytes(32).toString("base64url")}`;
      try {
        const id = await withTransaction(db, async (tx) => {
          // Locked so two requests can't both take the last free slot.
          await lockOrganization(tx, scope.organizationId);
          if ((await repository.countActive(tx, scope.workspaceId)) >= MAX_ACTIVE_KEYS) {
            throw new AppError(409, "CONFLICT", `A workspace can have ${MAX_ACTIVE_KEYS} active API keys. Revoke one first.`);
          }
          return repository.insert(tx, {
            ...scope,
            createdBy: userId,
            name: input.name,
            hash: hashKey(secret),
            prefix: secret.slice(0, 12),
            last4: secret.slice(-4),
            scopes: input.scopes,
            expiresInDays: input.expiresInDays,
          });
        });
        return { ...(await repository.find(db, id))!, secret };
      } catch (error) {
        if ((error as { code?: string }).code !== "23505") throw error;
        const message = "An active key already has this name.";
        throw new AppError(409, "CONFLICT", message, [{ field: "name", message }]);
      }
    },

    async revoke(userId: string, scope: TenantScope, keyId: string) {
      await authorize(userId, scope);
      if (!(await repository.revoke(db, scope, keyId))) throw notFound("API key");
    },

    /** For the gateway. Null for any reason a key doesn't work, so callers can't tell which. */
    verify: async (secret: string) =>
      KEY_PATTERN.test(secret) ? repository.authenticate(db, hashKey(secret)) : null,
  };
}

export type ApiKeysService = ReturnType<typeof createApiKeysService>;
