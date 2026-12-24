import { z } from "zod";

const password = z.string({ error: "Password is required." }).min(1, { error: "Password is required." }).max(128);
const code = z.string().regex(/^\d{6}$/, { error: "Enter the 6-digit code." });
const recoveryCode = z.string().min(16).max(40);

const oneProof = (value: { code?: string | undefined; recoveryCode?: string | undefined }) =>
  (value.code === undefined) !== (value.recoveryCode === undefined);
const oneProofMessage = { error: "Send either an authenticator code or a recovery code.", path: ["code"] };

export const setupSchema = z.object({ password });
export const codeSchema = z.object({ code });
export const reauthSchema = z
  .object({ password, code: code.optional(), recoveryCode: recoveryCode.optional() })
  .refine(oneProof, oneProofMessage);
export const loginCodeSchema = z
  .object({ challengeToken: z.string().max(100), code: code.optional(), recoveryCode: recoveryCode.optional() })
  .refine(oneProof, oneProofMessage);
