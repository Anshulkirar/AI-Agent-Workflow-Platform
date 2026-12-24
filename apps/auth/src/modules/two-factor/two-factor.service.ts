import { withTransaction, type Pool, type Queryable } from "@agentflow/db";
import QRCode from "qrcode";
import type { Config } from "../../config.js";
import { AppError } from "../../errors.js";
import { verifyPassword } from "../../lib/password.js";
import { generateSessionToken, hashSessionToken, isWellFormedToken } from "../../lib/tokens.js";
import { audit } from "../platform/platform.repository.js";
import {
  base32Encode,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  matchTotp,
  otpauthUri,
} from "./totp.js";

export type Proof = { code?: string | undefined; recoveryCode?: string | undefined };
export type RequestContext = { ip: string | null; userAgent: string | null };

// How long a user has to finish enrolling, or to type a code after their password.
const SETUP_MINUTES = 10;
const CHALLENGE_MINUTES = 5;
const CHALLENGE_ATTEMPTS = 5;
// Wrong guesses an account may collect before codes are refused for a while.
const ACCOUNT_ATTEMPTS = 10;
const LOCK_MINUTES = 15;

type TotpRow = { secret_encrypted: Buffer; enabled_at: Date | null };

const invalidCode = () => new AppError(401, "INVALID_TWO_FACTOR_CODE", "That code didn't match or was already used.");
const challengeExpired = () =>
  new AppError(401, "TWO_FACTOR_CHALLENGE_EXPIRED", "This sign-in attempt has expired. Enter your password again.");
const notEnabled = () => new AppError(409, "CONFLICT", "Two-factor authentication is not turned on.");
const alreadyEnabled = () => new AppError(409, "CONFLICT", "Two-factor authentication is already on.");

/** Server-side TOTP: enrollment, verification and recovery. Secrets and codes are checked only here. */
export function createTwoFactorService(db: Pool, config: Config) {
  const record = (tx: Queryable, userId: string, action: string, context: RequestContext) =>
    audit(tx, userId, `auth.2fa.${action}`, "user", userId, context);

  async function find(userId: string): Promise<TotpRow | null> {
    const { rows } = await db.query<TotpRow>("SELECT secret_encrypted, enabled_at FROM user_totp WHERE user_id = $1", [userId]);
    return rows[0] ?? null;
  }

  async function requirePassword(userId: string, password: string, context: RequestContext) {
    const { rows } = await db.query<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [userId]);
    if (!rows[0] || !(await verifyPassword(rows[0].password_hash, password))) {
      await record(db, userId, "reauthentication_failed", context);
      // Not 401: the session is fine, so the browser must not treat this as signed out.
      throw new AppError(403, "INVALID_CREDENTIALS", "Incorrect password.");
    }
  }

  /**
   * Counts a guess before checking it, in one statement, so parallel requests can't get extra tries.
   * A success resets the count.
   */
  async function reserveAttempt(userId: string, context: RequestContext) {
    const { rows } = await db.query<TotpRow & { locked_until: Date | null }>(
      `UPDATE user_totp SET
         failed_attempts = CASE WHEN locked_until IS NULL THEN failed_attempts + 1 ELSE 1 END,
         locked_until = CASE WHEN locked_until IS NULL AND failed_attempts + 1 >= $2
                             THEN now() + make_interval(mins => $3) END
       WHERE user_id = $1 AND (locked_until IS NULL OR locked_until <= now())
       RETURNING secret_encrypted, enabled_at, locked_until`,
      [userId, ACCOUNT_ATTEMPTS, LOCK_MINUTES],
    );
    if (rows[0]) return rows[0];
    if (!(await find(userId))) throw notEnabled();
    await record(db, userId, "blocked_while_locked", context);
    throw new AppError(429, "RATE_LIMITED", `Too many wrong codes. Try again in ${LOCK_MINUTES} minutes.`);
  }

  const clearAttempts = (tx: Queryable, userId: string) =>
    tx.query("UPDATE user_totp SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1", [userId]);

  /** Checks an authenticator code or spends a recovery code. Throws unless exactly that succeeds. */
  async function verifyFactor(userId: string, proof: Proof, context: RequestContext) {
    const row = await reserveAttempt(userId, context);
    if (!row.enabled_at) throw notEnabled();

    if (proof.code !== undefined) {
      const step = matchTotp(decryptSecret(row.secret_encrypted, config.TOTP_ENCRYPTION_KEY, userId), proof.code);
      if (step !== null) {
        // Only a step later than the last accepted one: a code seen once is worthless afterwards.
        const { rowCount } = await db.query(
          "UPDATE user_totp SET last_used_step = $2 WHERE user_id = $1 AND (last_used_step IS NULL OR last_used_step < $2)",
          [userId, step],
        );
        if (rowCount) {
          await clearAttempts(db, userId);
          return "totp" as const;
        }
      }
    } else if (proof.recoveryCode !== undefined) {
      const { rowCount } = await db.query(
        "UPDATE user_recovery_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL",
        [userId, hashRecoveryCode(proof.recoveryCode)],
      );
      if (rowCount) {
        await clearAttempts(db, userId);
        await record(db, userId, "recovery_code_used", context);
        return "recovery_code" as const;
      }
    }
    await record(db, userId, "code_rejected", context);
    throw invalidCode();
  }

  async function replaceRecoveryCodes(tx: Queryable, userId: string) {
    const codes = generateRecoveryCodes();
    await tx.query("DELETE FROM user_recovery_codes WHERE user_id = $1", [userId]);
    await tx.query(
      "INSERT INTO user_recovery_codes (user_id, code_hash) SELECT $1, unnest($2::bytea[])",
      [userId, codes.map(hashRecoveryCode)],
    );
    return codes;
  }

  return {
    async status(userId: string) {
      const { rows } = await db.query<{ enabled_at: Date; remaining: number }>(
        `SELECT t.enabled_at,
                (SELECT count(*)::int FROM user_recovery_codes c WHERE c.user_id = t.user_id AND c.used_at IS NULL) AS remaining
         FROM user_totp t WHERE t.user_id = $1 AND t.enabled_at IS NOT NULL`,
        [userId],
      );
      const row = rows[0];
      return { enabled: Boolean(row), enabledAt: row?.enabled_at.toISOString() ?? null, recoveryCodesRemaining: row?.remaining ?? 0 };
    },

    async isEnabled(userId: string) {
      return Boolean((await find(userId))?.enabled_at);
    },

    /** Step 1 of enrollment: a new secret, unused until `enable` proves the app has it. */
    async beginSetup(user: { id: string; email: string }, password: string, context: RequestContext) {
      await requirePassword(user.id, password, context);
      const secret = generateTotpSecret();
      const { rowCount } = await db.query(
        `INSERT INTO user_totp (user_id, secret_encrypted) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET secret_encrypted = EXCLUDED.secret_encrypted, created_at = now()
         WHERE user_totp.enabled_at IS NULL`,
        [user.id, encryptSecret(secret, config.TOTP_ENCRYPTION_KEY, user.id)],
      );
      if (!rowCount) throw alreadyEnabled();
      await record(db, user.id, "setup_started", context);
      const uri = otpauthUri(secret, user.email);
      // Drawn here: sending the URI to a QR code website would hand it the secret.
      return { secret: base32Encode(secret), otpauthUri: uri, qrCode: await QRCode.toDataURL(uri, { margin: 2, width: 220 }) };
    },

    /** Step 2: a correct code turns 2FA on. Returns the recovery codes, which are never readable again. */
    async enable(userId: string, sessionId: string, code: string, context: RequestContext) {
      const row = await reserveAttempt(userId, context);
      if (row.enabled_at) throw alreadyEnabled();
      const step = matchTotp(decryptSecret(row.secret_encrypted, config.TOTP_ENCRYPTION_KEY, userId), code);
      if (step === null) {
        await record(db, userId, "code_rejected", context);
        throw invalidCode();
      }
      return withTransaction(db, async (tx) => {
        const { rowCount } = await tx.query(
          `UPDATE user_totp SET enabled_at = now(), last_used_step = $3, failed_attempts = 0, locked_until = NULL
           WHERE user_id = $1 AND secret_encrypted = $2 AND enabled_at IS NULL
             AND created_at > now() - make_interval(mins => $4)`,
          [userId, row.secret_encrypted, step, SETUP_MINUTES],
        );
        if (!rowCount) throw new AppError(409, "CONFLICT", "This setup has expired. Start again.");
        const codes = await replaceRecoveryCodes(tx, userId);
        // Sessions opened before 2FA never passed it.
        await tx.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL", [userId, sessionId]);
        await record(tx, userId, "enabled", context);
        return codes;
      });
    },

    async disable(userId: string, password: string, proof: Proof, context: RequestContext) {
      await requirePassword(userId, password, context);
      await verifyFactor(userId, proof, context);
      await withTransaction(db, async (tx) => {
        await tx.query("DELETE FROM user_totp WHERE user_id = $1", [userId]);
        await tx.query("DELETE FROM user_recovery_codes WHERE user_id = $1", [userId]);
        await tx.query("DELETE FROM login_challenges WHERE user_id = $1", [userId]);
        await record(tx, userId, "disabled", context);
      });
    },

    async regenerateRecoveryCodes(userId: string, password: string, proof: Proof, context: RequestContext) {
      await requirePassword(userId, password, context);
      await verifyFactor(userId, proof, context);
      return withTransaction(db, async (tx) => {
        const codes = await replaceRecoveryCodes(tx, userId);
        await record(tx, userId, "recovery_codes_regenerated", context);
        return codes;
      });
    },

    /** After a correct password on a 2FA account. The token is not a session and opens nothing. */
    async startChallenge(userId: string, remember: boolean) {
      const token = generateSessionToken();
      await db.query("DELETE FROM login_challenges WHERE user_id = $1 AND expires_at <= now()", [userId]);
      await db.query(
        "INSERT INTO login_challenges (token_hash, user_id, remember, expires_at) VALUES ($1, $2, $3, now() + make_interval(mins => $4))",
        [hashSessionToken(token), userId, remember, CHALLENGE_MINUTES],
      );
      return token;
    },

    /** Returns who may now be signed in. The challenge works once. */
    async completeChallenge(token: string, proof: Proof, context: RequestContext) {
      if (!isWellFormedToken(token)) throw challengeExpired();
      const tokenHash = hashSessionToken(token);
      const { rows } = await db.query<{ user_id: string; remember: boolean }>(
        `UPDATE login_challenges c SET attempts = attempts + 1 FROM users u
         WHERE c.token_hash = $1 AND u.id = c.user_id AND u.suspended_at IS NULL
           AND c.attempts < $2 AND c.expires_at > now()
         RETURNING c.user_id, c.remember`,
        [tokenHash, CHALLENGE_ATTEMPTS],
      );
      const challenge = rows[0];
      if (!challenge) throw challengeExpired();
      const method = await verifyFactor(challenge.user_id, proof, context);
      const { rowCount } = await db.query("DELETE FROM login_challenges WHERE token_hash = $1", [tokenHash]);
      if (!rowCount) throw challengeExpired();
      await record(db, challenge.user_id, method === "totp" ? "login_succeeded" : "login_recovered", context);
      return { userId: challenge.user_id, remember: challenge.remember };
    },
  };
}

export type TwoFactorService = ReturnType<typeof createTwoFactorService>;
