import { randomBytes } from "node:crypto";
import { resolveTxt as dnsResolveTxt } from "node:dns/promises";
import { withTransaction, type Pool, type Queryable } from "@agentflow/db";
import type { SsoConnection, SsoDomain, SsoProvider, SsoSettings } from "@agentflow/types";
import { can } from "@agentflow/types";
import type { Config } from "../../config.js";
import { AppError } from "../../errors.js";
import { hashPassword } from "../../lib/password.js";
import { generateSessionToken, hashSessionToken, isWellFormedToken } from "../../lib/tokens.js";
import * as organizations from "../organizations/organizations.repository.js";
import { assertSeat, createOrganizationFor } from "../organizations/organizations.service.js";
import { audit } from "../platform/platform.repository.js";
import { effectivePlan } from "../subscriptions/allowance.js";
import { decryptSecret, encryptSecret } from "../two-factor/totp.js";
import { insertUser } from "../users/users.repository.js";
import { authorizationUrl, exchangeCode, ssoFailed, type ExternalIdentity } from "./oidc.js";
import * as saml from "./saml.js";
import type { ConnectionInput } from "./sso.schemas.js";

export type ResolveTxt = (name: string) => Promise<string[][]>;

export const STATE_TTL_SECONDS = 10 * 60;
const MAX_DOMAINS = 20;

type ConnectionRow = {
  organization_id: string;
  provider: SsoProvider;
  enabled: boolean;
  auto_provision: boolean;
  default_role: "member" | "viewer";
  client_id: string | null;
  client_secret_encrypted: Buffer | null;
  tenant_id: string | null;
  idp_entity_id: string | null;
  idp_sso_url: string | null;
  idp_certificate: string | null;
};
type DomainRow = { id: string; domain: string; token: string; verified_at: Date | null };
type StateRow = {
  organization_id: string;
  redirect_path: string;
  nonce: string | null;
  code_verifier: string | null;
  saml_request_id: string | null;
  identity: ExternalIdentity | null;
  created_at: Date;
};

const recordName = (domain: string) => `_agentflow-sso.${domain}`;
const recordValue = (token: string) => `agentflow-verification=${token}`;
const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);
const conflict = (message: string) => new AppError(409, "CONFLICT", message);
const notFound = (what: string) => new AppError(404, "NOT_FOUND", `${what} not found.`);
/** Refused even though the identity provider vouched for them. */
export const ssoRefused = (reason: "not_a_member" | "not_allowed") =>
  Object.assign(new AppError(403, "FORBIDDEN", "You can't sign in to this organization with SSO."), { reason });

/** Only same-site paths, so the sign-in flow can't be turned into an open redirect. */
export const safePath = (path: string | undefined) =>
  path && /^\/(?![/\\])[\x21-\x7e]*$/.test(path) ? path : "/dashboard";

const toConnection = (row: ConnectionRow): SsoConnection => ({
  provider: row.provider,
  enabled: row.enabled,
  autoProvision: row.auto_provision,
  defaultRole: row.default_role,
  clientId: row.client_id,
  hasClientSecret: row.client_secret_encrypted !== null,
  tenantId: row.tenant_id,
  idpEntityId: row.idp_entity_id,
  idpSsoUrl: row.idp_sso_url,
  idpCertificate: row.idp_certificate,
});

const toDomain = (row: DomainRow): SsoDomain => ({
  id: row.id,
  domain: row.domain,
  verified: row.verified_at !== null,
  recordName: recordName(row.domain),
  recordValue: recordValue(row.token),
});

/** Organization single sign-on: configuration by owners, and the sign-in flow. Knows nothing about HTTP. */
export function createSsoService(db: Pool, config: Config, resolveTxt: ResolveTxt = dnsResolveTxt) {
  const appUrl = config.APP_URL.replace(/\/$/, "");
  const redirectUri = `${appUrl}/api/v1/auth/sso/oidc/callback`;
  const serviceProvider = (organizationId: string) => ({
    entityId: `${appUrl}/saml/${organizationId}`,
    acsUrl: `${appUrl}/api/v1/auth/sso/saml/acs`,
  });

  /** Owners only: whoever controls the identity provider can sign in as anyone on the org's domains. */
  async function requireOwner(userId: string, organizationId: string) {
    const role = await organizations.findRole(db, organizationId, userId);
    if (!role) throw notFound("Organization");
    if (!can(role, "owners:manage")) throw new AppError(403, "FORBIDDEN", "Only an owner can manage single sign-on.");
  }

  async function findConnection(tx: Queryable, organizationId: string): Promise<ConnectionRow | null> {
    const { rows } = await tx.query<ConnectionRow>("SELECT * FROM sso_connections WHERE organization_id = $1", [
      organizationId,
    ]);
    return rows[0] ?? null;
  }

  async function listDomains(organizationId: string): Promise<DomainRow[]> {
    const { rows } = await db.query<DomainRow>(
      "SELECT id, domain, token, verified_at FROM sso_domains WHERE organization_id = $1 ORDER BY created_at, id",
      [organizationId],
    );
    return rows;
  }

  async function verifiedDomains(tx: Queryable, organizationId: string): Promise<string[]> {
    const { rows } = await tx.query<{ domain: string }>(
      "SELECT domain FROM sso_domains WHERE organization_id = $1 AND verified_at IS NOT NULL",
      [organizationId],
    );
    return rows.map((row) => row.domain);
  }

  const samlAllowed = async (organizationId: string) =>
    (await effectivePlan(db, organizationId))?.code === "enterprise";
  const requireSamlPlan = async (organizationId: string) => {
    if (!(await samlAllowed(organizationId))) {
      throw new AppError(402, "PLAN_LIMIT_REACHED", "SAML single sign-on is part of the Enterprise plan.");
    }
  };

  async function settings(userId: string, organizationId: string): Promise<SsoSettings> {
    await requireOwner(userId, organizationId);
    const connection = await findConnection(db, organizationId);
    const sp = serviceProvider(organizationId);
    return {
      connection: connection && toConnection(connection),
      domains: (await listDomains(organizationId)).map(toDomain),
      serviceProvider: { redirectUri, samlEntityId: sp.entityId, samlAcsUrl: sp.acsUrl },
      samlAllowed: await samlAllowed(organizationId),
      oidcAvailable: config.SSO_ENCRYPTION_KEY !== undefined,
    };
  }

  /** The state token goes to the identity provider; the browser token stays in this browser's cookie. */
  async function insertState(
    organizationId: string,
    redirectPath: string,
    fields: { nonce?: string; codeVerifier?: string; samlRequestId?: string },
  ) {
    const state = generateSessionToken();
    const browser = generateSessionToken();
    await db.query("DELETE FROM sso_login_states WHERE expires_at < now()");
    await db.query(
      `INSERT INTO sso_login_states
         (state_hash, organization_id, browser_hash, redirect_path, nonce, code_verifier, saml_request_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
      [
        hashSessionToken(state),
        organizationId,
        hashSessionToken(browser),
        redirectPath,
        fields.nonce ?? null,
        fields.codeVerifier ?? null,
        fields.samlRequestId ?? null,
        STATE_TTL_SECONDS,
      ],
    );
    return { state, browser };
  }

  /** Single use, and only for the browser that started the attempt. */
  async function consumeState(state: string | undefined, browser: string | undefined): Promise<StateRow> {
    if (isWellFormedToken(state) && isWellFormedToken(browser)) {
      const { rows } = await db.query<StateRow>(
        `DELETE FROM sso_login_states WHERE state_hash = $1 AND browser_hash = $2 AND expires_at > now()
         RETURNING organization_id, redirect_path, nonce, code_verifier, saml_request_id, identity, created_at`,
        [hashSessionToken(state), hashSessionToken(browser)],
      );
      if (rows[0]) return rows[0];
    }
    throw ssoFailed("This sign-in attempt has expired. Start again.");
  }

  async function enabledConnection(organizationId: string): Promise<ConnectionRow> {
    const connection = await findConnection(db, organizationId);
    if (!connection?.enabled) throw ssoRefused("not_allowed");
    if (connection.provider === "saml") await requireSamlPlan(organizationId);
    return connection;
  }

  /**
   * Turns a verified identity into an AgentFlow user who is a member of this organization.
   * The only ways to become a member here are: already being one, an invitation, or the owner
   * having switched on auto-provisioning. Never as owner or admin.
   */
  async function resolveUser(connection: ConnectionRow, identity: ExternalIdentity) {
    const organizationId = connection.organization_id;
    const email = identity.email.trim().toLowerCase();
    // Hashed outside the transaction (it is deliberately slow). Nobody knows the password:
    // an account created here signs in by SSO, or sets a password through "Forgot password".
    const passwordHash = await hashPassword(randomBytes(32).toString("base64url"));

    return withTransaction(db, async (tx) => {
      await organizations.lockOrganization(tx, organizationId);
      const domains = await verifiedDomains(tx, organizationId);
      if (!domains.includes(domainOf(email))) throw ssoRefused("not_allowed");

      type Account = { id: string; email: string; role: "member" | "admin"; suspended_at: Date | null };
      // Anyone with platform powers reads as "admin", however they were granted.
      const columns = `u.id, u.email, u.suspended_at,
        CASE WHEN EXISTS (SELECT 1 FROM platform_administrators p WHERE p.user_id = u.id) THEN 'admin' ELSE u.role END AS role`;
      const linked = (
        await tx.query<Account>(
          `SELECT ${columns} FROM sso_identities i JOIN users u ON u.id = i.user_id
           WHERE i.organization_id = $1 AND i.subject = $2`,
          [organizationId, identity.subject],
        )
      ).rows[0];
      let user =
        linked ?? (await tx.query<Account>(`SELECT ${columns} FROM users u WHERE u.email = $1`, [email])).rows[0];

      if (user) {
        // Platform administrators never sign in through a customer's identity provider.
        if (user.role === "admin" || user.suspended_at || !domains.includes(domainOf(user.email))) {
          throw ssoRefused("not_allowed");
        }
        if (!linked) {
          const other = await tx.query("SELECT 1 FROM sso_identities WHERE organization_id = $1 AND user_id = $2", [
            organizationId,
            user.id,
          ]);
          if (other.rowCount) throw ssoRefused("not_allowed");
        }
      }

      const isMember = user ? (await organizations.findRole(tx, organizationId, user.id)) !== null : false;
      let role: "admin" | "member" | "viewer" | null = null;
      if (!isMember) {
        const invitation = (
          await tx.query<{ role: "admin" | "member" | "viewer" }>(
            `DELETE FROM invitations WHERE organization_id = $1 AND email = $2 AND expires_at > now() RETURNING role`,
            [organizationId, user?.email ?? email],
          )
        ).rows[0];
        role = invitation?.role ?? (connection.auto_provision ? connection.default_role : null);
        if (!role) throw ssoRefused("not_a_member");
        await assertSeat(tx, organizationId, (await organizations.countSeats(tx, organizationId)).members);
      }

      const created = !user;
      if (!user) {
        const name = identity.name.trim().slice(0, 100) || email.split("@")[0]!.slice(0, 100);
        const row = await insertUser(tx, { email, name, passwordHash, role: "member" });
        if (!row) throw conflict("That account was just created. Sign in again.");
        user = { id: row.id, email: row.email, role: row.role, suspended_at: null };
      }
      if (role) await organizations.insertMembership(tx, organizationId, user.id, role);
      if (created) {
        // Everyone has a personal organization. Date the SSO one first so it opens by default.
        await tx.query("UPDATE memberships SET created_at = now() - interval '1 second' WHERE user_id = $1", [user.id]);
        await createOrganizationFor(tx, user.id, `${user.email.split("@")[0]!.slice(0, 80)}'s organization`);
      }

      await tx.query(
        `INSERT INTO sso_identities (organization_id, subject, user_id) VALUES ($1, $2, $3)
         ON CONFLICT (organization_id, subject) DO UPDATE SET last_login_at = now()`,
        [organizationId, identity.subject, user.id],
      );
      await audit(tx, user.id, "auth.sso.sign_in", "organization", organizationId, {
        provider: connection.provider,
        joined: role,
        created,
      });
      return user.id;
    });
  }

  async function finish(connection: ConnectionRow, identity: ExternalIdentity, redirectPath: string) {
    const userId = await resolveUser(connection, identity);
    const membership = await organizations.resolveMembership(db, userId, connection.organization_id);
    return { userId, redirectPath, workspaceId: membership?.workspaceId };
  }

  return {
    settings,

    async save(userId: string, organizationId: string, input: ConnectionInput) {
      await requireOwner(userId, organizationId);
      if (input.provider === "saml") await requireSamlPlan(organizationId);
      await withTransaction(db, async (tx) => {
        await organizations.lockOrganization(tx, organizationId);
        const current = await findConnection(tx, organizationId);
        if (input.enabled && (await verifiedDomains(tx, organizationId)).length === 0) {
          throw conflict("Verify a domain before turning single sign-on on.");
        }

        const next = {
          clientId: input.provider === "saml" ? null : input.clientId,
          tenantId: input.provider === "microsoft" ? input.tenantId : null,
          idpEntityId: input.provider === "saml" ? input.idpEntityId : null,
          idpSsoUrl: input.provider === "saml" ? input.idpSsoUrl : null,
          idpCertificate: input.provider === "saml" ? input.idpCertificate : null,
        };
        // A different identity provider means the old subjects and pending attempts mean nothing.
        const replaced =
          current &&
          (current.provider !== input.provider ||
            current.client_id !== next.clientId ||
            current.tenant_id !== next.tenantId ||
            current.idp_entity_id !== next.idpEntityId);
        if (replaced) {
          await tx.query("DELETE FROM sso_identities WHERE organization_id = $1", [organizationId]);
          await tx.query("DELETE FROM sso_login_states WHERE organization_id = $1", [organizationId]);
        }

        let secret: Buffer | null = null;
        if (input.provider !== "saml") {
          if (!config.SSO_ENCRYPTION_KEY) throw conflict("This server has no SSO_ENCRYPTION_KEY, so it can't store a client secret.");
          secret = input.clientSecret
            ? encryptSecret(Buffer.from(input.clientSecret), config.SSO_ENCRYPTION_KEY, organizationId)
            : // Keep the stored secret only for the same app registration.
              !replaced && current ? current.client_secret_encrypted : null;
          if (!secret) throw new AppError(400, "VALIDATION_ERROR", "Some fields are invalid.", [{ field: "clientSecret", message: "Client secret is required." }]);
        }

        await tx.query(
          `INSERT INTO sso_connections (organization_id, provider, enabled, auto_provision, default_role, client_id,
             client_secret_encrypted, tenant_id, idp_entity_id, idp_sso_url, idp_certificate)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (organization_id) DO UPDATE SET
             provider = $2, enabled = $3, auto_provision = $4, default_role = $5, client_id = $6,
             client_secret_encrypted = $7, tenant_id = $8, idp_entity_id = $9, idp_sso_url = $10,
             idp_certificate = $11, updated_at = now()`,
          [organizationId, input.provider, input.enabled, input.autoProvision, input.defaultRole, next.clientId,
            secret, next.tenantId, next.idpEntityId, next.idpSsoUrl, next.idpCertificate],
        );
        await audit(tx, userId, "organization.sso.save", "organization", organizationId, {
          provider: input.provider,
          enabled: input.enabled,
          autoProvision: input.autoProvision,
        });
      });
      return settings(userId, organizationId);
    },

    async remove(userId: string, organizationId: string) {
      await requireOwner(userId, organizationId);
      await db.query("DELETE FROM sso_connections WHERE organization_id = $1", [organizationId]);
      await audit(db, userId, "organization.sso.delete", "organization", organizationId);
    },

    async addDomain(userId: string, organizationId: string, domain: string) {
      await requireOwner(userId, organizationId);
      if ((await listDomains(organizationId)).length >= MAX_DOMAINS) throw conflict(`At most ${MAX_DOMAINS} domains.`);
      await db.query(
        "INSERT INTO sso_domains (organization_id, domain, token) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [organizationId, domain, randomBytes(24).toString("base64url")],
      );
      return settings(userId, organizationId);
    },

    async verifyDomain(userId: string, organizationId: string, domainId: string) {
      await requireOwner(userId, organizationId);
      const row = (await listDomains(organizationId)).find((candidate) => candidate.id === domainId);
      if (!row) throw notFound("Domain");
      // A missing record and a DNS failure look the same to the owner: not proven yet.
      const records = await resolveTxt(recordName(row.domain)).catch(() => [] as string[][]);
      if (!records.some((parts) => parts.join("") === recordValue(row.token))) {
        throw conflict("The DNS record wasn't found. It can take a while to appear.");
      }
      try {
        await db.query("UPDATE sso_domains SET verified_at = COALESCE(verified_at, now()) WHERE id = $1", [row.id]);
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw conflict("Another organization has verified this domain.");
        throw error;
      }
      await audit(db, userId, "organization.sso.domain_verified", "organization", organizationId, { domain: row.domain });
      return settings(userId, organizationId);
    },

    async removeDomain(userId: string, organizationId: string, domainId: string) {
      await requireOwner(userId, organizationId);
      await withTransaction(db, async (tx) => {
        await organizations.lockOrganization(tx, organizationId);
        const { rowCount } = await tx.query("DELETE FROM sso_domains WHERE organization_id = $1 AND id = $2", [
          organizationId,
          domainId,
        ]);
        if (!rowCount) throw notFound("Domain");
        if ((await verifiedDomains(tx, organizationId)).length === 0) {
          await tx.query("UPDATE sso_connections SET enabled = false WHERE organization_id = $1", [organizationId]);
        }
      });
      return settings(userId, organizationId);
    },

    /** Picks the organization from the email's domain and returns where to send the browser. */
    async start(email: string, next: string | undefined) {
      const domain = domainOf(email);
      const { rows } = await db.query<ConnectionRow>(
        `SELECT c.* FROM sso_connections c JOIN sso_domains d ON d.organization_id = c.organization_id
         WHERE d.domain = $1 AND d.verified_at IS NOT NULL AND c.enabled`,
        [domain],
      );
      const connection = rows[0];
      if (!connection) throw new AppError(404, "NOT_FOUND", "Single sign-on isn't set up for that email domain.");
      const redirectPath = safePath(next);

      if (connection.provider === "saml") {
        await requireSamlPlan(connection.organization_id);
        const requestId = `_${randomBytes(20).toString("hex")}`;
        const { state, browser } = await insertState(connection.organization_id, redirectPath, { samlRequestId: requestId });
        const url = await saml.redirectUrl(samlSettings(connection), serviceProvider(connection.organization_id), requestId, state);
        return { url, browser };
      }

      const nonce = generateSessionToken();
      const codeVerifier = generateSessionToken();
      const { state, browser } = await insertState(connection.organization_id, redirectPath, { nonce, codeVerifier });
      const url = authorizationUrl(oidcSettings(connection), { redirectUri, state, nonce, codeVerifier, email, domain });
      return { url, browser };
    },

    async completeOidc(state: string | undefined, browser: string | undefined, code: string) {
      const attempt = await consumeState(state, browser);
      const connection = await enabledConnection(attempt.organization_id);
      if (connection.provider === "saml" || !attempt.nonce || !attempt.code_verifier) throw ssoFailed();
      if (!config.SSO_ENCRYPTION_KEY || !connection.client_secret_encrypted) throw ssoFailed();
      const identity = await exchangeCode(
        oidcSettings(connection),
        {
          clientSecret: decryptSecret(connection.client_secret_encrypted, config.SSO_ENCRYPTION_KEY, connection.organization_id).toString(),
          code,
          codeVerifier: attempt.code_verifier,
          redirectUri,
          nonce: attempt.nonce,
        },
        await verifiedDomains(db, connection.organization_id),
      );
      return finish(connection, identity, attempt.redirect_path);
    },

    /**
     * The identity provider's cross-site POST carries no cookie, so nobody is signed in here. The
     * verified assertion is parked until the browser comes back through `completeSaml`.
     */
    async receiveSaml(relayState: string, samlResponse: string) {
      if (!isWellFormedToken(relayState)) throw ssoFailed();
      const stateHash = hashSessionToken(relayState);
      const attempt = (
        await db.query<StateRow>(
          "SELECT * FROM sso_login_states WHERE state_hash = $1 AND identity IS NULL AND expires_at > now()",
          [stateHash],
        )
      ).rows[0];
      if (!attempt?.saml_request_id) throw ssoFailed("This sign-in attempt has expired. Start again.");
      const connection = await enabledConnection(attempt.organization_id);
      if (connection.provider !== "saml") throw ssoFailed();

      const identity = await saml.readResponse(
        samlSettings(connection),
        serviceProvider(connection.organization_id),
        { id: attempt.saml_request_id, issuedAt: attempt.created_at },
        samlResponse,
      );
      const { rowCount } = await db.query(
        "UPDATE sso_login_states SET identity = $2 WHERE state_hash = $1 AND identity IS NULL",
        [stateHash, JSON.stringify(identity)],
      );
      if (!rowCount) throw ssoFailed();
    },

    async completeSaml(state: string | undefined, browser: string | undefined) {
      const attempt = await consumeState(state, browser);
      if (!attempt.identity) throw ssoFailed();
      const connection = await enabledConnection(attempt.organization_id);
      return finish(connection, attempt.identity, attempt.redirect_path);
    },
  };
}

const oidcSettings = (row: ConnectionRow) => ({
  provider: row.provider as "google" | "microsoft",
  clientId: row.client_id!,
  tenantId: row.tenant_id,
});

const samlSettings = (row: ConnectionRow): saml.SamlConnection => ({
  idpEntityId: row.idp_entity_id!,
  idpSsoUrl: row.idp_sso_url!,
  idpCertificate: row.idp_certificate!,
});

export type SsoService = ReturnType<typeof createSsoService>;
