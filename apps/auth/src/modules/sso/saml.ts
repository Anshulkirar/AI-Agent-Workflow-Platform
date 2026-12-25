// SAML 2.0, service-provider initiated only. XML signature checks are left to node-saml.
import { SAML, ValidateInResponseTo, type Profile } from "@node-saml/node-saml";
import { ssoFailed, type ExternalIdentity } from "./oidc.js";

export type SamlConnection = { idpEntityId: string; idpSsoUrl: string; idpCertificate: string };
export type ServiceProvider = { entityId: string; acsUrl: string };

const EMAIL_ATTRIBUTES = [
  "email",
  "mail",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "urn:oid:0.9.2342.19200300.100.1.3",
];
const NAME_ATTRIBUTES = [
  "displayName",
  "name",
  "http://schemas.microsoft.com/identity/claims/displayname",
  "urn:oid:2.16.840.1.113730.3.1.241",
];

/** `requestId` is the one AuthnRequest this instance may create, or whose answer it will accept. */
function client(connection: SamlConnection, sp: ServiceProvider, requestId: string, issuedAt = new Date()) {
  return new SAML({
    issuer: sp.entityId,
    audience: sp.entityId,
    callbackUrl: sp.acsUrl,
    entryPoint: connection.idpSsoUrl,
    idpCert: connection.idpCertificate,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    signatureAlgorithm: "sha256",
    identifierFormat: null,
    disableRequestedAuthnContext: true,
    acceptedClockSkewMs: 60_000,
    generateUniqueId: () => requestId,
    validateInResponseTo: ValidateInResponseTo.always,
    cacheProvider: {
      getAsync: async (key) => (key === requestId ? issuedAt.toISOString() : null),
      saveAsync: async (_key, value) => ({ value, createdAt: issuedAt.getTime() }),
      removeAsync: async (key) => key,
    },
  });
}

export function redirectUrl(connection: SamlConnection, sp: ServiceProvider, requestId: string, relayState: string) {
  return client(connection, sp, requestId).getAuthorizeUrlAsync(relayState, undefined, {});
}

/** Checks the signature, audience, time window and that this answers our own request. */
export async function readResponse(
  connection: SamlConnection,
  sp: ServiceProvider,
  request: { id: string; issuedAt: Date },
  samlResponse: string,
): Promise<ExternalIdentity> {
  let profile: Profile;
  try {
    const result = await client(connection, sp, request.id, request.issuedAt).validatePostResponseAsync({
      SAMLResponse: samlResponse,
    });
    if (!result.profile) throw new Error("no profile in SAML response");
    profile = result.profile;
  } catch (error) {
    throw Object.assign(ssoFailed(), { cause: error });
  }
  if (profile.issuer !== connection.idpEntityId) throw ssoFailed();
  // A transient NameID changes every time, so it can't identify anyone.
  if (!profile.nameID || profile.nameIDFormat?.endsWith(":transient")) {
    throw ssoFailed("The identity provider must send a persistent NameID.");
  }

  const attribute = (names: string[]) => {
    for (const name of names) {
      const value = profile[name];
      if (typeof value === "string" && value) return value;
    }
    return "";
  };
  return {
    subject: profile.nameID,
    email: attribute(EMAIL_ATTRIBUTES) || (profile.nameID.includes("@") ? profile.nameID : ""),
    name: attribute(NAME_ATTRIBUTES),
  };
}
