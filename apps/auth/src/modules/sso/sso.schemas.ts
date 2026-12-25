import { X509Certificate } from "node:crypto";
import { z } from "zod";

const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/, {
    error: "Enter a domain such as example.com.",
  });

/** Accepts a PEM certificate or the bare base64 that identity providers often show. */
const certificate = z
  .string()
  .trim()
  .max(10_000)
  .transform((value, context) => {
    const body = value.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
    const pem = `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)?.join("\n")}\n-----END CERTIFICATE-----\n`;
    try {
      new X509Certificate(pem);
    } catch {
      context.addIssue({ code: "custom", message: "This is not a valid X.509 certificate." });
      return z.NEVER;
    }
    return pem;
  });

const shared = {
  enabled: z.boolean(),
  autoProvision: z.boolean().default(false),
  defaultRole: z.enum(["member", "viewer"]).default("member"),
};
const clientId = z.string({ error: "Client ID is required." }).trim().min(1, { error: "Client ID is required." }).max(300);
const clientSecret = z.string().trim().min(1).max(1000).optional();

export const connectionSchema = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("google"), clientId, clientSecret, ...shared }),
  z.object({
    provider: z.literal("microsoft"),
    clientId,
    clientSecret,
    // A specific directory only. "common" or "organizations" would accept any Microsoft tenant.
    tenantId: z.string().trim().toLowerCase().pipe(z.guid({ error: "Enter your Directory (tenant) ID." })),
    ...shared,
  }),
  z.object({
    provider: z.literal("saml"),
    idpEntityId: z.string().trim().min(1, { error: "IdP entity ID is required." }).max(500),
    idpSsoUrl: z.url({ protocol: /^https$/, error: "Enter the provider's https sign-in URL." }).max(1000),
    idpCertificate: certificate,
    ...shared,
  }),
]);

export const domainSchema = z.object({ domain });

export const startSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email({ error: "Enter a valid email address." }).max(254)),
  next: z.string().max(500).optional(),
});

export type ConnectionInput = z.output<typeof connectionSchema>;
