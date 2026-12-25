// OpenID Connect against Google and Microsoft: authorization code flow with PKCE. No database.
import { createHash } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { AppError } from "../../errors.js";

export type OidcConnection = { provider: "google" | "microsoft"; clientId: string; tenantId: string | null };

/** What an identity provider told us, after every check on it has passed. */
export type ExternalIdentity = { subject: string; email: string; name: string };

export const ssoFailed = (message = "The identity provider's response could not be verified.") =>
  new AppError(401, "UNAUTHENTICATED", message);

/**
 * Fixed per provider rather than read from a configurable URL, so nobody can point this server
 * at an issuer (or an internal address) of their choosing.
 */
function endpoints({ provider, tenantId }: OidcConnection) {
  if (provider === "google") {
    return {
      issuer: "https://accounts.google.com",
      authorize: "https://accounts.google.com/o/oauth2/v2/auth",
      token: "https://oauth2.googleapis.com/token",
      jwks: "https://www.googleapis.com/oauth2/v3/certs",
    };
  }
  const base = `https://login.microsoftonline.com/${tenantId}`;
  return {
    issuer: `${base}/v2.0`,
    authorize: `${base}/oauth2/v2.0/authorize`,
    token: `${base}/oauth2/v2.0/token`,
    jwks: `${base}/discovery/v2.0/keys`,
  };
}

export function authorizationUrl(
  connection: OidcConnection,
  input: { redirectUri: string; state: string; nonce: string; codeVerifier: string; email: string; domain: string },
): string {
  const url = new URL(endpoints(connection).authorize);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: connection.clientId,
    redirect_uri: input.redirectUri,
    scope: "openid email profile",
    state: input.state,
    nonce: input.nonce,
    code_challenge: createHash("sha256").update(input.codeVerifier).digest("base64url"),
    code_challenge_method: "S256",
    login_hint: input.email,
    prompt: "select_account",
    ...(connection.provider === "google" && { hd: input.domain }),
  }).toString();
  return url.toString();
}

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/** Trades the code for an ID token and checks signature, issuer, audience, expiry and nonce. */
export async function exchangeCode(
  connection: OidcConnection,
  input: { clientSecret: string; code: string; codeVerifier: string; redirectUri: string; nonce: string },
  verifiedDomains: string[],
): Promise<ExternalIdentity> {
  const { issuer, token, jwks } = endpoints(connection);

  let claims: JWTPayload;
  try {
    const response = await fetch(token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
        client_id: connection.clientId,
        client_secret: input.clientSecret,
        code_verifier: input.codeVerifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await response.json()) as { id_token?: unknown };
    if (!response.ok || typeof body.id_token !== "string") throw new Error(`token endpoint answered ${response.status}`);

    let keys = keySets.get(jwks);
    if (!keys) keySets.set(jwks, (keys = createRemoteJWKSet(new URL(jwks))));
    ({ payload: claims } = await jwtVerify(body.id_token, keys, {
      issuer,
      audience: connection.clientId,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "iat", "nonce"],
      maxTokenAge: "10m",
      clockTolerance: 60,
    }));
  } catch (error) {
    throw Object.assign(ssoFailed(), { cause: error });
  }

  if (claims["nonce"] !== input.nonce) throw ssoFailed();
  // A token also meant for other clients must name us as the one it was issued to.
  if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims["azp"] !== connection.clientId) throw ssoFailed();

  const text = (name: string) => (typeof claims[name] === "string" ? (claims[name] as string) : "");
  if (connection.provider === "google") {
    // `hd` is set only for Google Workspace accounts; a personal account can carry any address.
    if (claims["email_verified"] !== true || !verifiedDomains.includes(text("hd").toLowerCase())) {
      throw ssoFailed("Use your organization's Google Workspace account.");
    }
    return { subject: claims.sub!, email: text("email"), name: text("name") };
  }
  if (text("tid").toLowerCase() !== connection.tenantId) throw ssoFailed();
  return {
    // `oid` stays the same if the app registration is replaced; `sub` does not.
    subject: text("oid") || claims.sub!,
    email: text("email") || text("preferred_username"),
    name: text("name"),
  };
}
