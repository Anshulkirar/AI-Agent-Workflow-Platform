import { isIP } from "node:net";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Config } from "../../config.js";
import { clearSessionCookie } from "../sessions/session-cookie.js";
import type { PasswordResetService } from "./password-reset.service.js";

const requestSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email({ error: "Enter a valid email address." }).max(254)),
});
const confirmSchema = z.object({
  token: z.string().max(100),
  password: z
    .string()
    .min(12, { error: "Use at least 12 characters." })
    .max(128, { error: "Use at most 128 characters." }),
});

export const passwordResetRoutes: FastifyPluginAsync<{ passwordReset: PasswordResetService; config: Config }> = async (
  app,
  { passwordReset, config },
) => {
  const limited = { config: { rateLimit: { max: config.LOGIN_RATE_LIMIT, timeWindow: "15 minutes" } } };

  app.post("/request", limited, async (request, reply) => {
    const { email } = requestSchema.parse(request.body);
    await passwordReset.request(email);
    return reply.code(202).send({ accepted: true });
  });

  app.post("/confirm", limited, async (request, reply) => {
    const { token, password } = confirmSchema.parse(request.body);
    await passwordReset.confirm(token, password, isIP(request.ip) ? request.ip : null);
    clearSessionCookie(reply, config);
    return reply.code(204).send();
  });
};
