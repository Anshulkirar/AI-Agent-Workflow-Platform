"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { Lock } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { AuthRequestError, authClient } from "@/lib/auth/client";
import { FormField } from "./FormField";

export function ResetPasswordForm() {
  // undefined: not read yet; "": the link has no token.
  const [token, setToken] = useState<string>();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const found = new URLSearchParams(window.location.hash.slice(1)).get("token");
    setToken((current) => found ?? current ?? "");
    // Keep the token out of the address bar and browser history.
    if (found) window.history.replaceState(null, "", window.location.pathname);
  }, []);

  const tooShort = password.length > 0 && password.length < 12;
  const mismatch = confirm.length > 0 && confirm !== password;
  const ready = password.length >= 12 && confirm === password;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || !token) return;
    setBusy(true);
    setError(null);
    try {
      await authClient.confirmPasswordReset(token, password);
      setDone(true);
    } catch (reason) {
      setError(reason instanceof AuthRequestError ? (reason.details[0]?.message ?? reason.message) : "Something went wrong. Please try again.");
      setBusy(false);
    }
  };

  if (token === undefined) return null;

  return (
    <div className="text-center">
      <h1 className="text-3xl font-bold tracking-tight">Choose a new password</h1>
      {done ? (
        <>
          <p role="status" className="mt-4 text-sm text-muted-foreground">Your password is changed and you&apos;re signed out on all devices.</p>
          <Link href="/login" className={buttonVariants({ size: "lg", className: "mt-6 w-full" })}>Sign in</Link>
        </>
      ) : !token ? (
        <p className="mt-4 text-sm text-muted-foreground">Open this page from the link in your reset email.</p>
      ) : (
        <form noValidate onSubmit={submit} className="mt-8 space-y-4 text-left">
          <FormField
            id="reset-password"
            type="password"
            label="New password"
            autoComplete="new-password"
            placeholder="At least 12 characters"
            icon={<Lock className="size-4" />}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            error={tooShort ? "Use at least 12 characters." : undefined}
            disabled={busy}
          />
          <FormField
            id="reset-confirm"
            type="password"
            label="Confirm new password"
            autoComplete="new-password"
            icon={<Lock className="size-4" />}
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            error={mismatch ? "Passwords do not match." : undefined}
            disabled={busy}
          />
          {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
          <button type="submit" disabled={!ready || busy} className={buttonVariants({ size: "lg", className: "w-full" })}>
            {busy ? "Saving…" : "Set new password"}
          </button>
        </form>
      )}
      {!done && (
        <Link href="/forgot-password" className="mt-6 inline-block text-sm font-semibold text-primary hover:underline">Request a new link</Link>
      )}
    </div>
  );
}
