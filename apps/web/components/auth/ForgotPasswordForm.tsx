"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Mail } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { AuthRequestError, authClient } from "@/lib/auth/client";
import { FormField } from "./FormField";

export function ForgotPasswordForm() {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await authClient.requestPasswordReset(email);
      setSent(true);
    } catch (reason) {
      setError(reason instanceof AuthRequestError ? (reason.details[0]?.message ?? reason.message) : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="text-center">
      <h1 className="text-3xl font-bold tracking-tight">Reset your password</h1>
      {sent ? (
        // The same words whether or not the account exists.
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          If an account exists for {email.trim()}, we&apos;ve emailed a link to reset its password. The link works once, for one hour.
        </p>
      ) : (
        <form noValidate onSubmit={submit} className="mt-8 space-y-4 text-left">
          <FormField
            id="forgot-email"
            type="email"
            label="Email address"
            autoComplete="email"
            placeholder="you@example.com"
            icon={<Mail className="size-4" />}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            error={error}
            disabled={busy}
          />
          <button type="submit" disabled={busy || !email.trim()} className={buttonVariants({ size: "lg", className: "w-full" })}>
            {busy ? "Sending…" : "Send reset link"}
          </button>
        </form>
      )}
      <Link href="/login" className="mt-6 inline-block text-sm font-semibold text-primary hover:underline">Back to sign in</Link>
    </div>
  );
}
