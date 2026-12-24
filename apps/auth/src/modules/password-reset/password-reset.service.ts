import { withTransaction, type Pool } from "@agentflow/db";
import type { Config } from "../../config.js";
import { AppError } from "../../errors.js";
import { hashPassword } from "../../lib/password.js";
import { generateSessionToken, hashSessionToken, isWellFormedToken } from "../../lib/tokens.js";
import { audit } from "../platform/platform.repository.js";

const EXPIRY_MINUTES = 60;
// One email per account per minute, however many IPs ask.
const COOLDOWN_SECONDS = 60;

const invalidLink = () => new AppError(400, "BAD_REQUEST", "This reset link is invalid or has expired.");

/**
 * Password reset. The raw token exists only in the email: it is made when the worker is about to
 * send (`issueLink`), and neither the outbox nor the token table ever stores it.
 */
export function createPasswordResetService(db: Pool, config: Config) {
  return {
    /**
     * Queues the email, if the account exists. One statement either way, so neither the answer
     * nor its timing says whether it did.
     */
    async request(email: string) {
      await db.query(
        `WITH account AS (
           SELECT id, email, name FROM users u WHERE email = $1 AND suspended_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM password_reset_tokens t
                             WHERE t.user_id = u.id AND t.created_at > now() - make_interval(secs => $3))
         ), created AS (
           -- A placeholder no token can match, until the link is issued.
           INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
           SELECT id, $2, now() + make_interval(mins => $4) FROM account
           RETURNING id, user_id
         ), superseded AS (
           UPDATE password_reset_tokens SET used_at = now()
           WHERE used_at IS NULL AND user_id IN (SELECT user_id FROM created)
         )
         INSERT INTO notification_outbox (dedupe_key, recipient_email, recipient_name, template, subject, variables)
         SELECT 'password-reset:' || c.id, a.email, a.name, 'password_reset', 'Reset your AgentFlow password',
                jsonb_build_object('name', a.name, 'resetId', c.id)
         FROM created c JOIN account a ON a.id = c.user_id`,
        [email, hashSessionToken(generateSessionToken()), COOLDOWN_SECONDS, EXPIRY_MINUTES],
      );
    },

    /** For the worker only. A retried email gets a fresh token, and the previous one stops working. */
    async issueLink(resetId: string): Promise<string | null> {
      const token = generateSessionToken();
      const { rowCount } = await db.query(
        `UPDATE password_reset_tokens t SET token_hash = $2 FROM users u
         WHERE t.id = $1 AND u.id = t.user_id AND u.suspended_at IS NULL
           AND t.used_at IS NULL AND t.expires_at > now()`,
        [resetId, hashSessionToken(token)],
      );
      // In the fragment, which browsers never send to a server, so it stays out of access logs.
      return rowCount ? `${config.APP_URL.replace(/\/$/, "")}/reset-password#token=${token}` : null;
    },

    /** Sets the new password and signs the account out everywhere. Two-factor stays on. */
    async confirm(token: string, password: string, ip: string | null) {
      if (!isWellFormedToken(token)) throw invalidLink();
      const passwordHash = await hashPassword(password);
      await withTransaction(db, async (tx) => {
        // Spending the token and checking it are one statement: of two parallel requests, one wins.
        const { rows } = await tx.query<{ user_id: string }>(
          `UPDATE password_reset_tokens SET used_at = now()
           WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
          [hashSessionToken(token)],
        );
        const userId = rows[0]?.user_id;
        if (!userId) throw invalidLink();
        await tx.query("UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1", [userId, passwordHash]);
        await tx.query("UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [userId]);
        await tx.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
        await tx.query("DELETE FROM login_challenges WHERE user_id = $1", [userId]);
        await audit(tx, userId, "auth.password_reset.completed", "user", userId, { ip });
      });
    },
  };
}

export type PasswordResetService = ReturnType<typeof createPasswordResetService>;
