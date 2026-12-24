// RFC 6238 one-time passwords and the encryption of their secrets. No database, no HTTP.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_SECONDS = 30;

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
  return output;
}

/** 160 bits, the size RFC 4226 recommends for HMAC-SHA1. */
export const generateTotpSecret = () => randomBytes(20);

export function otpauthUri(secret: Buffer, account: string, issuer = "AgentFlow") {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${base32Encode(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`;
}

export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", secret).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

export const totpStep = (now = Date.now()) => Math.floor(now / 1000 / STEP_SECONDS);

/** The step a code belongs to (now, or one either side for clock drift), or null. */
export function matchTotp(secret: Buffer, code: string, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = totpStep(now);
  let match: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    if (timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code))) match = step;
  }
  return match;
}

const encryptionKey = (key: string) => createHash("sha256").update(key).digest();

/** `userId` is authenticated with the ciphertext, so one user's secret can't be moved to another. */
export function encryptSecret(secret: Buffer, key: string, userId: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(key), iv).setAAD(Buffer.from(userId));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

export function decryptSecret(stored: Buffer, key: string, userId: string): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(key), stored.subarray(0, 12), { authTagLength: 16 })
    .setAAD(Buffer.from(userId))
    .setAuthTag(stored.subarray(12, 28));
  return Buffer.concat([decipher.update(stored.subarray(28)), decipher.final()]);
}

/** Ten codes of 80 random bits each, shown once, like "k3f9-2xq7-mb4t-9wzd". */
export function generateRecoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, () =>
    base32Encode(randomBytes(10)).toLowerCase().match(/.{4}/g)!.join("-"),
  );
}

/** A fast hash is enough: unlike passwords, these are far too random to guess from the hash. */
export function hashRecoveryCode(code: string): Buffer {
  return createHash("sha256").update(code.toLowerCase().replace(/[^a-z0-9]/g, "")).digest();
}
