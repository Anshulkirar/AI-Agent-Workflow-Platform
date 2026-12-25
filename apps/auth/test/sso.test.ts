import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { WORKSPACE_COOKIE_NAME } from "@agentflow/types";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { SignedXml } from "xml-crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPool } from "@agentflow/db";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ada, register, sessionCookie, testDatabaseUrl, withSession } from "./helpers.js";

const APP_URL = "http://localhost:3000";
const TENANT = "11111111-2222-3333-4444-555555555555";
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const idpKey = fixture("saml-test.key.pem");
const idpCert = fixture("saml-test.cert.pem");

const config = loadConfig({
  INTERNAL_API_TOKEN: "test-internal-token-of-at-least-32-characters",
  TOTP_ENCRYPTION_KEY: "test-totp-encryption-key-of-32-chars-min",
  SSO_ENCRYPTION_KEY: "test-sso-encryption-key-of-32-characters",
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  AUTH_DATABASE_URL: testDatabaseUrl(),
  REGISTER_RATE_LIMIT: "1000",
  APP_URL,
});
const db = createPool(config.AUTH_DATABASE_URL, { max: 4 });
const records = new Map<string, string>();
let app: ReturnType<typeof buildApp>;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;

beforeAll(async () => {
  keys = await generateKeyPair("RS256");
});
beforeEach(async () => {
  await db.query("TRUNCATE users, sessions, organizations CASCADE");
  records.clear();
  app = buildApp({ config, db, resolveTxt: async (name) => (records.has(name) ? [[records.get(name)!]] : []) });
  await app.ready();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await app.close();
});
afterAll(() => db.end());

async function owner(person: object = ada) {
  const session = sessionCookie(await register(app, person))!.value;
  const cookies = withSession(session);
  const list = (await app.inject({ url: "/organizations", cookies })).json();
  const orgId = list[0].id as string;
  return { cookies, orgId, base: `/organizations/${orgId}/sso` };
}

type Owner = Awaited<ReturnType<typeof owner>>;

async function verifyDomain({ cookies, base }: Owner, domain = "example.com") {
  const added = await app.inject({ method: "POST", url: `${base}/domains`, cookies, payload: { domain } });
  const row = added.json().domains.find((entry: { domain: string }) => entry.domain === domain);
  records.set(row.recordName, row.recordValue);
  return app.inject({ method: "POST", url: `${base}/domains/${row.id}/verify`, cookies });
}

const microsoft = {
  provider: "microsoft",
  clientId: "client-1",
  clientSecret: "secret-value-1",
  tenantId: TENANT,
  enabled: true,
  autoProvision: false,
  defaultRole: "member",
};

async function configured(overrides: object = {}) {
  const admin = await owner();
  expect((await verifyDomain(admin)).statusCode).toBe(200);
  const saved = await app.inject({ method: "PUT", url: admin.base, cookies: admin.cookies, payload: { ...microsoft, ...overrides } });
  expect(saved.statusCode).toBe(200);
  return admin;
}

async function start(email: string, next?: string) {
  const response = await app.inject({ method: "POST", url: "/auth/sso/start", payload: { email, next } });
  const browser = response.cookies.find((cookie) => cookie.name === "af_sso")!;
  return { response, url: new URL(response.json().url), cookies: { af_sso: browser.value } };
}

/** Plays the identity provider: signs an ID token for the attempt and serves it and the public key. */
async function stubProvider(url: URL, claims: Record<string, unknown>, options: { issuer?: string; audience?: string } = {}) {
  const idToken = await new SignJWT({ nonce: url.searchParams.get("nonce"), tid: TENANT, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(options.issuer ?? `https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(options.audience ?? "client-1")
    .setSubject("sub-1")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  vi.stubGlobal("fetch", async (input: string | URL) =>
    String(input).includes("/keys") ? Response.json({ keys: [jwk] }) : Response.json({ id_token: idToken }),
  );
}

const callback = (url: URL, cookies: Record<string, string>) =>
  app.inject({ url: `/auth/sso/oidc/callback?code=abc&state=${url.searchParams.get("state")}`, cookies });

async function signIn(claims: Record<string, unknown>, options?: { issuer?: string; audience?: string }) {
  const attempt = await start("ada@example.com", "/agents");
  await stubProvider(attempt.url, claims, options);
  return { ...attempt, result: await callback(attempt.url, attempt.cookies) };
}

const adaClaims = { oid: "oid-ada", email: "ada@example.com", name: "Ada" };

async function joinedRole(orgId: string, email: string) {
  const { rows } = await db.query(
    "SELECT m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.organization_id = $1 AND u.email = $2",
    [orgId, email],
  );
  return rows[0]?.role ?? null;
}

describe("configuration", () => {
  it("is for owners only and never returns the client secret", async () => {
    const admin = await configured();
    const settings = await app.inject({ url: admin.base, cookies: admin.cookies });
    expect(settings.json().connection.hasClientSecret).toBe(true);
    expect(settings.body).not.toContain("secret-value-1");

    const other = sessionCookie(await register(app, { ...ada, email: "eve@other.com" }))!.value;
    expect((await app.inject({ url: admin.base, cookies: withSession(other) })).statusCode).toBe(404);
    await db.query(
      "INSERT INTO memberships (organization_id, user_id, role) SELECT $1, id, 'admin' FROM users WHERE email = 'eve@other.com'",
      [admin.orgId],
    );
    expect((await app.inject({ url: admin.base, cookies: withSession(other) })).statusCode).toBe(403);
  });

  it("cannot be enabled without a verified domain, and a domain has one owner", async () => {
    const first = await owner();
    const early = await app.inject({ method: "PUT", url: first.base, cookies: first.cookies, payload: microsoft });
    expect(early.statusCode).toBe(409);
    expect((await verifyDomain(first)).statusCode).toBe(200);
    const second = await owner({ ...ada, email: "eve@other.com" });
    expect((await verifyDomain(second)).statusCode).toBe(409);
  });

  it("limits SAML to the enterprise plan", async () => {
    const admin = await owner();
    await verifyDomain(admin);
    const payload = { provider: "saml", idpEntityId: "urn:idp", idpSsoUrl: "https://idp.test/sso", idpCertificate: idpCert, enabled: true };
    expect((await app.inject({ method: "PUT", url: admin.base, cookies: admin.cookies, payload })).statusCode).toBe(402);
  });
});

describe("OpenID Connect sign-in", () => {
  it("signs a member in with a new session and keeps the requested page", async () => {
    const admin = await configured();
    const { result, url, cookies } = await signIn(adaClaims);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(result.headers.location).toBe(`${APP_URL}/agents`);
    expect(result.cookies.find((cookie) => cookie.name === WORKSPACE_COOKIE_NAME)?.value).toBeTruthy();
    const session = sessionCookie(result)!.value;
    const me = await app.inject({ url: "/auth/me", cookies: withSession(session) });
    expect(me.json().user.email).toBe("ada@example.com");
    expect(await joinedRole(admin.orgId, "ada@example.com")).toBe("owner");

    // The same state cannot be used twice.
    expect((await callback(url, cookies)).headers.location).toContain("sso_error=failed");
  });

  it.each([
    ["issuer", adaClaims, { issuer: "https://login.microsoftonline.com/other/v2.0" }],
    ["audience", adaClaims, { audience: "another-app" }],
    ["nonce", { ...adaClaims, nonce: "wrong" }, {}],
    ["tenant", { ...adaClaims, tid: "99999999-2222-3333-4444-555555555555" }, {}],
  ])("rejects a wrong %s", async (_name, claims, options) => {
    await configured();
    const { result } = await signIn(claims, options);
    expect(result.headers.location).toContain("sso_error=failed");
    expect(sessionCookie(result)).toBeUndefined();
  });

  it("rejects a callback in a browser that did not start the attempt", async () => {
    await configured();
    const mine = await start("ada@example.com");
    const theirs = await start("ada@example.com");
    await stubProvider(mine.url, adaClaims);
    expect((await callback(mine.url, theirs.cookies)).headers.location).toContain("sso_error=failed");
    expect((await callback(mine.url, {})).headers.location).toContain("sso_error=failed");
  });

  it("does not add strangers unless they are invited or auto-provisioning is on", async () => {
    const admin = await configured();
    const bob = { oid: "oid-bob", email: "bob@example.com", name: "Bob" };
    expect((await signIn(bob)).result.headers.location).toContain("sso_error=not_a_member");
    expect(await joinedRole(admin.orgId, "bob@example.com")).toBeNull();

    const invite = { email: "bob@example.com", role: "viewer" };
    await app.inject({ method: "POST", url: `/organizations/${admin.orgId}/invitations`, cookies: admin.cookies, payload: invite });
    expect((await signIn(bob)).result.headers.location).toBe(`${APP_URL}/agents`);
    expect(await joinedRole(admin.orgId, "bob@example.com")).toBe("viewer");
  });

  it("auto-provisions with the default role, only on verified domains", async () => {
    const admin = await configured({ autoProvision: true });
    await signIn({ oid: "oid-bob", email: "bob@example.com" });
    expect(await joinedRole(admin.orgId, "bob@example.com")).toBe("member");

    const outside = await signIn({ oid: "oid-x", email: "x@elsewhere.com" });
    expect(outside.result.headers.location).toContain("sso_error=not_allowed");

    // A second provider account can't claim Bob's user by presenting the same address.
    const again = await signIn({ oid: "oid-impostor", email: "bob@example.com" });
    expect(again.result.headers.location).toContain("sso_error=not_allowed");
  });

  it("never signs a platform administrator in", async () => {
    await configured();
    await db.query("UPDATE users SET role = 'admin' WHERE email = 'ada@example.com'");
    expect((await signIn(adaClaims)).result.headers.location).toContain("sso_error=not_allowed");
  });

  it("still asks for the second factor", async () => {
    await configured();
    await db.query(
      "INSERT INTO user_totp (user_id, secret_encrypted, enabled_at) SELECT id, '\\x00', now() FROM users WHERE email = 'ada@example.com'",
    );
    const { result } = await signIn(adaClaims);
    expect(result.headers.location).toMatch(/\/login\?next=%2Fagents#challenge=/);
    expect(sessionCookie(result)).toBeUndefined();
  });
});

/** Plays a SAML identity provider: answers the AuthnRequest with a signed assertion. */
function samlResponse(url: URL, orgId: string, email: string) {
  const request = inflateRawSync(Buffer.from(url.searchParams.get("SAMLRequest")!, "base64")).toString();
  const inResponseTo = /\bID="([^"]+)"/.exec(request)![1];
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 5 * 60_000).toISOString();
  const acs = `${APP_URL}/api/v1/auth/sso/saml/acs`;
  const assertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_a1" Version="2.0" IssueInstant="${now}">` +
    `<saml:Issuer>urn:idp</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData InResponseTo="${inResponseTo}" NotOnOrAfter="${later}" Recipient="${acs}"/>` +
    `</saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${now}" NotOnOrAfter="${later}"><saml:AudienceRestriction>` +
    `<saml:Audience>${APP_URL}/saml/${orgId}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${now}"><saml:AuthnContext><saml:AuthnContextClassRef>` +
    `urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    `</saml:Assertion>`;
  const signer = new SignedXml({
    privateKey: idpKey,
    signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
    canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
  });
  signer.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
    transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"],
  });
  signer.computeSignature(assertion, { location: { reference: "//*[local-name(.)='Issuer']", action: "after" } });
  return (
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_r1" Version="2.0" IssueInstant="${now}" ` +
    `InResponseTo="${inResponseTo}" Destination="${acs}">` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    signer.getSignedXml() +
    `</samlp:Response>`
  );
}

describe("SAML sign-in", () => {
  async function samlOrg() {
    const admin = await owner();
    await verifyDomain(admin);
    await db.query("UPDATE organization_subscriptions SET plan_code = 'enterprise' WHERE organization_id = $1", [admin.orgId]);
    const payload = { provider: "saml", idpEntityId: "urn:idp", idpSsoUrl: "https://idp.test/sso", idpCertificate: idpCert, enabled: true };
    expect((await app.inject({ method: "PUT", url: admin.base, cookies: admin.cookies, payload })).statusCode).toBe(200);
    return admin;
  }
  const post = (url: URL, xml: string) =>
    app.inject({
      method: "POST",
      url: "/auth/sso/saml/acs",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        SAMLResponse: Buffer.from(xml).toString("base64"),
        RelayState: url.searchParams.get("RelayState")!,
      }).toString(),
    });

  it("signs in only after the browser that started returns", async () => {
    const admin = await samlOrg();
    const attempt = await start("ada@example.com");
    const accepted = await post(attempt.url, samlResponse(attempt.url, admin.orgId, "ada@example.com"));
    expect(accepted.headers.location).toContain("/api/v1/auth/sso/saml/complete?state=");
    expect(sessionCookie(accepted)).toBeUndefined();
    const path = new URL(accepted.headers.location as string).pathname.replace("/api/v1", "");
    const url = `${path}${new URL(accepted.headers.location as string).search}`;

    expect((await app.inject({ url })).headers.location).toContain("sso_error=failed");
    const done = await app.inject({ url, cookies: attempt.cookies });
    expect(done.headers.location).toBe(`${APP_URL}/dashboard`);
    expect(sessionCookie(done)?.value).toBeTruthy();
  });

  it("rejects a tampered assertion and one for another organization", async () => {
    const admin = await samlOrg();
    const first = await start("ada@example.com");
    const tampered = samlResponse(first.url, admin.orgId, "ada@example.com").replace(">ada@example.com<", ">eve@example.com<");
    expect((await post(first.url, tampered)).headers.location).toContain("sso_error=failed");
    const second = await start("ada@example.com");
    const elsewhere = samlResponse(second.url, "00000000-0000-0000-0000-000000000000", "ada@example.com");
    expect((await post(second.url, elsewhere)).headers.location).toContain("sso_error=failed");
  });
});
