"use client";

import { useState, type FormEvent } from "react";
import { ArrowRight, LoaderCircle } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { inputClass } from "@/components/ui/Field";
import { AuthRequestError, authClient } from "@/lib/auth/client";
import { cn } from "@/lib/cn";

/** The second step of signing in. The server checks the code and only then sets the session cookie. */
export function TwoFactorStep({ challengeToken, onSignedIn, onRestart }: {
  challengeToken: string;
  onSignedIn: () => void;
  /** Back to the password form, with the reason if the server ended the attempt. */
  onRestart: (reason?: string) => void;
}) {
  const [useRecovery, setUseRecovery] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = useRecovery ? value.trim().length >= 16 : value.length === 6;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await authClient.completeLogin(challengeToken, useRecovery ? { recoveryCode: value.trim() } : { code: value });
      onSignedIn();
    } catch (reason) {
      if (reason instanceof AuthRequestError && reason.code === "TWO_FACTOR_CHALLENGE_EXPIRED") return onRestart(reason.message);
      setError(reason instanceof AuthRequestError ? reason.message : "Something went wrong. Please try again.");
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="text-center">
        <h1 className="text-3xl font-bold tracking-tight">Two-factor authentication</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {useRecovery ? "Enter one of your recovery codes. Each works once." : "Enter the 6-digit code from your authenticator app."}
        </p>
      </div>
      <form noValidate onSubmit={submit} className="mt-8 space-y-4">
        <input
          autoFocus
          key={useRecovery ? "recovery" : "code"}
          inputMode={useRecovery ? "text" : "numeric"}
          autoComplete={useRecovery ? "off" : "one-time-code"}
          maxLength={useRecovery ? 40 : 6}
          value={value}
          onChange={(event) => setValue(useRecovery ? event.target.value : event.target.value.replace(/\D/g, ""))}
          aria-label={useRecovery ? "Recovery code" : "6-digit code"}
          aria-invalid={error ? true : undefined}
          placeholder={useRecovery ? "xxxx-xxxx-xxxx-xxxx" : "123456"}
          className={cn(inputClass, "h-12 text-center font-mono text-lg tracking-widest")}
        />
        {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
        <button type="submit" disabled={!ready || busy} className={buttonVariants({ size: "lg", className: "w-full" })}>
          {busy ? <LoaderCircle className="size-4 animate-spin" /> : <ArrowRight className="size-4" />}
          {busy ? "Verifying…" : "Verify"}
        </button>
      </form>
      <div className="mt-6 flex justify-between text-xs font-semibold text-primary">
        <button type="button" onClick={() => onRestart()} className="hover:underline">Back to sign in</button>
        <button
          type="button"
          onClick={() => {
            setUseRecovery((current) => !current);
            setValue("");
            setError(null);
          }}
          className="hover:underline"
        >
          {useRecovery ? "Use authenticator code" : "Use a recovery code"}
        </button>
      </div>
    </div>
  );
}
