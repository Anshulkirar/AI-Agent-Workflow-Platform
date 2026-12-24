/**
 * The variables to render an email with. A password reset is queued without its link: the auth
 * service creates it now, so the token is never stored. Null means the request is no longer valid.
 */
export async function emailVariables(
  notification: { template: string; variables: Record<string, unknown> },
  auth: { url: string; headers: Record<string, string> },
): Promise<Record<string, unknown> | null> {
  if (notification.template !== "password_reset") return notification.variables;
  const resetId = String(notification.variables.resetId ?? "");
  const response = await fetch(new URL(`/internal/password-resets/${encodeURIComponent(resetId)}/link`, auth.url), {
    method: "POST",
    headers: auth.headers,
    signal: AbortSignal.timeout(5_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Auth service returned ${response.status} for a reset link`);
  const { resetUrl } = (await response.json()) as { resetUrl: string };
  return { ...notification.variables, resetUrl };
}
