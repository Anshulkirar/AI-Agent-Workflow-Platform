import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** How far a webhook's timestamp may be from our clock. Older requests can't be replayed. */
export const TOLERANCE_SECONDS = 300;

export const newWebhookToken = () => randomBytes(24).toString("base64url");
export const newWebhookSecret = () => `whsec_${randomBytes(32).toString("base64url")}`;

/** `sha256=HMAC(secret, "<timestamp>.<raw body>")`: the timestamp is signed, so it can't be refreshed. */
export const sign = (secret: string, timestamp: string, body: Buffer) =>
  `sha256=${createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")}`;

export function verifySignature(secret: string, timestamp: string, signature: string, body: Buffer, now = Date.now()) {
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(sign(secret, timestamp, body));
  const supplied = Buffer.from(signature);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest();

/** AES-256-GCM, so a copy of the database alone can't be used to forge webhooks. */
export function secretBox(key: string) {
  const derived = sha256(key);
  return {
    seal(secret: string): Buffer {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", derived, iv);
      const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    open(sealed: Buffer): string {
      const decipher = createDecipheriv("aes-256-gcm", derived, sealed.subarray(0, 12));
      decipher.setAuthTag(sealed.subarray(12, 28));
      return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}

export type SecretBox = ReturnType<typeof secretBox>;
