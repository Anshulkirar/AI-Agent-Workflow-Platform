import { createHash, randomBytes } from "node:crypto";
import { withTransaction, type Pool } from "@agentflow/db";
import type { OAuthIntegration, TenantContext, TenantScope } from "@agentflow/types";
import type { Config } from "../../config.js";
import { AppError, notFound } from "../../errors.js";
import { decryptCredentials, encryptCredentials } from "../tools/crypto.js";
import { integrations, ProviderError, providers, type Credentials, type ProviderId } from "./providers.js";

type Tokens = { accessToken: string; refreshToken?: string };

type Row = {
  id: string;
  integration_id: string;
  provider: ProviderId;
  account_id: string;
  account_name: string;
  scopes: string[];
  tokens_encrypted: string;
  expires_at: Date | null;
  status: "connected" | "error";
  last_error: string | null;
  connected_at: Date;
  last_tested_at: Date | null;
};

const digest = (value: string) => createHash("sha256").update(value).digest();
const expiry = (expiresIn?: number) => (expiresIn ? new Date(Date.now() + expiresIn * 1000) : null);
const badRequest = (message: string) => new AppError(400, "BAD_REQUEST", message);

export function createOAuthService(db: Pool, config: Config) {
  /** Where every provider sends the browser back. Register exactly this address with each one. */
  const redirectUri = `${config.APP_URL.replace(/\/$/, "")}/integrations/callback`;

  const credentialsOf: Record<ProviderId, Credentials | null> = {
    google: pair(config.OAUTH_GOOGLE_CLIENT_ID, config.OAUTH_GOOGLE_CLIENT_SECRET),
    github: pair(config.OAUTH_GITHUB_CLIENT_ID, config.OAUTH_GITHUB_CLIENT_SECRET),
    slack: pair(config.OAUTH_SLACK_CLIENT_ID, config.OAUTH_SLACK_CLIENT_SECRET),
    notion: pair(config.OAUTH_NOTION_CLIENT_ID, config.OAUTH_NOTION_CLIENT_SECRET),
  };

  function setup(integrationId: string) {
    const integration = Object.hasOwn(integrations, integrationId) ? integrations[integrationId]! : null;
    if (!integration) throw notFound("Integration");
    const credentials = credentialsOf[integration.provider];
    if (!credentials) throw new AppError(409, "CONFLICT", "This integration is not configured on this server.");
    return { integration, credentials, provider: providers[integration.provider] };
  }

  const seal = (tokens: Tokens) => encryptCredentials(tokens, config.TOOL_CREDENTIALS_KEY);
  const open = (row: Pick<Row, "tokens_encrypted">) =>
    decryptCredentials(row.tokens_encrypted, config.TOOL_CREDENTIALS_KEY) as Tokens;

  const find = async (scope: TenantScope, integrationId: string) => {
    const { rows } = await db.query<Row>(
      "SELECT * FROM oauth_connections WHERE organization_id = $1 AND workspace_id = $2 AND integration_id = $3",
      [scope.organizationId, scope.workspaceId, integrationId],
    );
    return rows[0] ?? null;
  };
  const connectionOf = async (scope: TenantScope, integrationId: string) => {
    const row = await find(scope, integrationId);
    if (!row) throw notFound("Connection");
    return row;
  };

  /**
   * Revoking can end every token the same account gave this app (Google does), so it only happens
   * when no other connection uses that account. Best effort: the local copy is deleted regardless.
   */
  async function revokeUnused(row: Row) {
    const credentials = credentialsOf[row.provider];
    if (!credentials) return;
    const others = await db.query(
      "SELECT 1 FROM oauth_connections WHERE provider = $1 AND account_id = $2 AND id <> $3 LIMIT 1",
      [row.provider, row.account_id, row.id],
    );
    if (others.rows.length) return;
    try {
      await providers[row.provider].revoke(credentials, open(row));
    } catch {
      // The user can also revoke access from the provider's own settings.
    }
  }

  /**
   * A usable access token, refreshed first when it is about to expire. The row is locked, so two
   * callers can't both spend a refresh token that only works once.
   */
  async function accessToken(scope: TenantScope, integrationId: string): Promise<string> {
    const { credentials, provider } = setup(integrationId);
    return withTransaction(db, async (tx) => {
      const { rows } = await tx.query<Row>(
        `SELECT * FROM oauth_connections WHERE organization_id = $1 AND workspace_id = $2 AND integration_id = $3 FOR UPDATE`,
        [scope.organizationId, scope.workspaceId, integrationId],
      );
      const row = rows[0];
      if (!row) throw notFound("Connection");
      const tokens = open(row);
      if (!row.expires_at || row.expires_at.getTime() > Date.now() + 60_000) return tokens.accessToken;
      if (!tokens.refreshToken) throw new ProviderError("The access token has expired. Reconnect the integration.", true);
      const next = await provider.token(credentials, { grant_type: "refresh_token", refresh_token: tokens.refreshToken });
      await tx.query("UPDATE oauth_connections SET tokens_encrypted = $2, expires_at = $3, updated_at = now() WHERE id = $1", [
        row.id,
        // Providers that don't rotate refresh tokens don't send one back.
        seal({ accessToken: next.accessToken, refreshToken: next.refreshToken ?? tokens.refreshToken }),
        expiry(next.expiresIn),
      ]);
      return next.accessToken;
    });
  }

  async function list(scope: TenantScope): Promise<OAuthIntegration[]> {
    const { rows } = await db.query<Row>(
      "SELECT * FROM oauth_connections WHERE organization_id = $1 AND workspace_id = $2",
      [scope.organizationId, scope.workspaceId],
    );
    return Object.entries(integrations).map(([id, integration]) => {
      const row = rows.find((item) => item.integration_id === id);
      return {
        id,
        configured: credentialsOf[integration.provider] !== null,
        permissions: integration.permissions.map(({ scopes: _scopes, ...permission }) => permission),
        connection: row
          ? {
              accountName: row.account_name,
              scopes: row.scopes,
              status: row.status,
              error: row.last_error,
              connectedAt: row.connected_at.toISOString(),
              lastTestedAt: row.last_tested_at?.toISOString() ?? null,
            }
          : null,
      };
    });
  }

  return {
    list,
    accessToken,

    /** Returns the provider's consent page for this user to visit. */
    async authorize(tenant: TenantContext, integrationId: string, requested: string[]) {
      const { integration, credentials, provider } = setup(integrationId);
      const chosen = integration.permissions.filter((item) => item.required || requested.includes(item.key));
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      await db.query("DELETE FROM oauth_states WHERE expires_at < now()");
      await db.query(
        `INSERT INTO oauth_states (state_hash, user_id, organization_id, workspace_id, integration_id, scopes, code_verifier, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now() + interval '10 minutes')`,
        [digest(state), tenant.userId, tenant.organizationId, tenant.workspaceId, integrationId, chosen.map((item) => item.key), verifier],
      );
      const url = new URL(provider.authorizeUrl);
      url.search = new URLSearchParams({
        client_id: credentials.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        state,
        ...provider.authorizeParams(chosen.flatMap((item) => item.scopes)),
        ...(provider.pkce && { code_challenge: digest(verifier).toString("base64url"), code_challenge_method: "S256" }),
      }).toString();
      return { url: url.toString() };
    },

    /** The other half: trades the code for tokens and saves the connection. */
    async complete(tenant: TenantContext, state: string, code: string) {
      // Deleting it is what makes it single use. Someone else's state, or one from another
      // workspace, matches nothing, so nobody can attach their account to another person's session.
      const { rows } = await db.query<{ integration_id: string; scopes: string[]; code_verifier: string }>(
        `DELETE FROM oauth_states WHERE state_hash = $1 AND user_id = $2 AND organization_id = $3 AND workspace_id = $4
         AND expires_at > now() RETURNING integration_id, scopes, code_verifier`,
        [digest(state), tenant.userId, tenant.organizationId, tenant.workspaceId],
      );
      const pending = rows[0];
      if (!pending) {
        throw badRequest("This sign-in link has expired or was started in another workspace. Start again from Integrations.");
      }
      const { integration, credentials, provider } = setup(pending.integration_id);

      const tokens = await provider.token(credentials, {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        ...(provider.pkce && { code_verifier: pending.code_verifier }),
      });
      // Users can untick permissions on some consent screens: keep only what was really granted.
      const granted = integration.permissions.filter(
        (item) => pending.scopes.includes(item.key) && (!tokens.scopes || item.scopes.every((scope) => tokens.scopes!.includes(scope))),
      );
      const missing = integration.permissions.find((item) => item.required && !granted.includes(item));
      if (missing) throw badRequest(`“${missing.label}” is required. Connect again and allow it.`);
      const account = tokens.account ?? (await provider.account(tokens.accessToken));

      const previous = await find(tenant, pending.integration_id);
      await db.query(
        `INSERT INTO oauth_connections (organization_id, workspace_id, integration_id, provider, account_id, account_name,
           scopes, tokens_encrypted, expires_at, connected_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (workspace_id, integration_id) DO UPDATE SET account_id = EXCLUDED.account_id,
           account_name = EXCLUDED.account_name, scopes = EXCLUDED.scopes, tokens_encrypted = EXCLUDED.tokens_encrypted,
           expires_at = EXCLUDED.expires_at, connected_by = EXCLUDED.connected_by, status = 'connected',
           last_error = NULL, connected_at = now(), last_tested_at = NULL, updated_at = now()`,
        [
          tenant.organizationId, tenant.workspaceId, pending.integration_id, integration.provider, account.id, account.name,
          granted.map((item) => item.key), seal(tokens), expiry(tokens.expiresIn), tenant.userId,
        ],
      );
      if (previous && previous.account_id !== account.id) await revokeUnused(previous);
      return { integrationId: pending.integration_id, accountName: account.name };
    },

    /** Calls the provider with the stored token, and records whether it still works. */
    async test(scope: TenantScope, integrationId: string) {
      const row = await connectionOf(scope, integrationId);
      let error: string | null = null;
      try {
        await providers[row.provider].account(await accessToken(scope, integrationId));
      } catch (failure) {
        if (!(failure instanceof ProviderError)) throw failure;
        error = failure.revoked ? "Access was revoked or has expired. Reconnect the integration." : failure.message;
      }
      await db.query(
        "UPDATE oauth_connections SET status = $2, last_error = $3, last_tested_at = now(), updated_at = now() WHERE id = $1",
        [row.id, error ? "error" : "connected", error],
      );
      return { ok: error === null, error };
    },

    async disconnect(scope: TenantScope, integrationId: string) {
      const row = await connectionOf(scope, integrationId);
      await revokeUnused(row);
      await db.query("DELETE FROM oauth_connections WHERE id = $1", [row.id]);
    },
  };
}

function pair(clientId?: string, clientSecret?: string): Credentials | null {
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export type OAuthService = ReturnType<typeof createOAuthService>;
