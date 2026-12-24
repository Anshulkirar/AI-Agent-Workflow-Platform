"use client";

/* eslint-disable @next/next/no-img-element */
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Download, ShieldCheck, ShieldOff, Smartphone } from "lucide-react";
import type { TwoFactorSetupResponse, TwoFactorStatus } from "@agentflow/types";
import { buttonVariants } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/CopyButton";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass } from "@/components/ui/Field";
import { AuthRequestError, twoFactorClient, type TwoFactorProof } from "@/lib/auth/client";
import { cn } from "@/lib/cn";
import { downloadFile } from "@/lib/download";
import { formatDate } from "@/lib/format";
import { toast } from "@/lib/toast";
import { Section } from "./SettingsKit";

const message = (reason: unknown) => (reason instanceof AuthRequestError ? reason.message : "Something went wrong. Please try again.");

/** The signed-in user's 2FA state, from the auth service. */
export function useTwoFactorStatus() {
  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    twoFactorClient.status().then(
      (next) => {
        setStatus(next);
        setError(null);
      },
      (reason) => setError(message(reason)),
    );
  }, []);
  useEffect(reload, [reload]);
  return { status, error, reload };
}

export function TwoFactorSection({ status, error, reload }: ReturnType<typeof useTwoFactorStatus>) {
  const [dialog, setDialog] = useState<"setup" | "disable" | "regenerate" | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const enabled = status?.enabled ?? false;

  const showCodes = (next: string[]) => {
    setDialog(null);
    setCodes(next);
    reload();
  };

  return (
    <>
      <Section
        title="Two-factor authentication"
        description="Require a code from an authenticator app in addition to your password."
        action={
          status && (
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold",
                enabled ? "bg-success-soft text-success" : "bg-amber-500/10 text-amber-700 dark:text-amber-400",
              )}
            >
              {enabled ? <ShieldCheck size={13} /> : <ShieldOff size={13} />}
              {enabled ? "Enabled" : "Not enabled"}
            </span>
          )
        }
        footer={
          !status ? undefined : enabled ? (
            <>
              <button type="button" onClick={() => setDialog("regenerate")} className={buttonVariants({ variant: "secondary", size: "sm" })}>
                Regenerate recovery codes
              </button>
              <button type="button" onClick={() => setDialog("disable")} className={buttonVariants({ variant: "ghost", size: "sm", className: "text-danger hover:bg-danger-soft hover:text-danger" })}>
                Turn off
              </button>
            </>
          ) : (
            <button type="button" onClick={() => setDialog("setup")} className={buttonVariants({ size: "sm" })}>
              <Smartphone size={14} />
              Set up authenticator app
            </button>
          )
        }
      >
        {error ? (
          <p className="text-sm text-danger">
            {error}{" "}
            <button type="button" onClick={reload} className="font-semibold underline">Try again</button>
          </p>
        ) : !status ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : enabled ? (
          <dl className="grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs text-muted-foreground">Authenticator app</dt>
              <dd className="mt-0.5 font-medium">Added {status.enabledAt ? formatDate(status.enabledAt) : ""}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Recovery codes</dt>
              <dd className="mt-0.5 font-medium">{status.recoveryCodesRemaining} unused</dd>
            </div>
          </dl>
        ) : (
          <p className="text-sm text-muted-foreground">Works with Google Authenticator, 1Password, Authy and any app that supports TOTP.</p>
        )}
      </Section>

      {dialog === "setup" && <SetupDialog onClose={() => setDialog(null)} onEnabled={showCodes} />}
      {dialog === "disable" && (
        <ReauthDialog
          title="Turn off two-factor authentication?"
          submitLabel="Turn off 2FA"
          onClose={() => setDialog(null)}
          onSubmit={async (password, proof) => {
            await twoFactorClient.disable(password, proof);
            setDialog(null);
            reload();
            toast({ tone: "info", title: "Two-factor authentication turned off" });
          }}
        />
      )}
      {dialog === "regenerate" && (
        <ReauthDialog
          title="Regenerate recovery codes"
          submitLabel="Replace codes"
          onClose={() => setDialog(null)}
          onSubmit={async (password, proof) => showCodes((await twoFactorClient.regenerate(password, proof)).recoveryCodes)}
        />
      )}
      {codes && <RecoveryCodesDialog codes={codes} onClose={() => setCodes(null)} />}
    </>
  );
}

function PasswordInput({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <Field label="Your password" htmlFor="tfa-password">
      <input id="tfa-password" type="password" autoComplete="current-password" autoFocus value={value} onChange={(event) => onChange(event.target.value)} className={inputClass} />
    </Field>
  );
}

function SetupDialog({ onClose, onEnabled }: { onClose: () => void; onEnabled: (codes: string[]) => void }) {
  const [password, setPassword] = useState("");
  const [setup, setSetup] = useState<TwoFactorSetupResponse | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = setup ? code.length === 6 : password.length > 0;

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (setup) onEnabled((await twoFactorClient.enable(code)).recoveryCodes);
      else setSetup(await twoFactorClient.setup(password));
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Set up authenticator app"
      description={setup ? "Scan the code, then confirm with a number from your app." : "Confirm your password to continue."}
      footer={
        <>
          <button type="button" onClick={onClose} className={buttonVariants({ variant: "secondary" })}>Cancel</button>
          <button type="button" disabled={!ready || busy} onClick={() => void submit()} className={buttonVariants()}>
            {busy ? "Checking…" : setup ? "Verify & turn on" : "Continue"}
          </button>
        </>
      }
    >
      <form noValidate onSubmit={submit} className="space-y-4 text-sm">
        {!setup ? (
          <PasswordInput value={password} onChange={setPassword} />
        ) : (
          <>
            <img src={setup.qrCode} alt="QR code for your authenticator app" width={220} height={220} className="mx-auto rounded-xl bg-white" />
            <p className="text-xs text-muted-foreground">Can&apos;t scan it? Enter this setup key instead (time-based, 6 digits).</p>
            <div className="flex items-center gap-2 rounded-xl border border-border bg-muted/60 p-3">
              <code className="min-w-0 flex-1 break-all font-mono text-sm tracking-wider">{setup.secret.match(/.{1,4}/g)?.join(" ")}</code>
              <CopyButton value={setup.secret} label="Copy setup key" />
            </div>
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              maxLength={6}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))}
              placeholder="123456"
              aria-label="6-digit code"
              className={cn(inputClass, "h-12 text-center font-mono text-xl tracking-[0.5em]")}
            />
          </>
        )}
        {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
        <button type="submit" className="sr-only">Submit</button>
      </form>
    </Dialog>
  );
}

/** Password plus a current code (or a recovery code), for changes that weaken or replace 2FA. */
function ReauthDialog({ title, submitLabel, onClose, onSubmit }: {
  title: string;
  submitLabel: string;
  onClose: () => void;
  onSubmit: (password: string, proof: TwoFactorProof) => Promise<void>;
}) {
  const [password, setPassword] = useState("");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isCode = /^\d{6}$/.test(value.trim());
  const ready = password.length > 0 && (isCode || value.trim().length >= 16);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(password, isCode ? { code: value.trim() } : { recoveryCode: value.trim() });
    } catch (reason) {
      setError(message(reason));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      description="Confirm your password and a code from your authenticator app. A recovery code also works."
      footer={
        <>
          <button type="button" onClick={onClose} className={buttonVariants({ variant: "secondary" })}>Cancel</button>
          <button type="button" disabled={!ready || busy} onClick={() => void submit()} className={buttonVariants()}>
            {busy ? "Checking…" : submitLabel}
          </button>
        </>
      }
    >
      <form noValidate onSubmit={submit} className="space-y-4">
        <PasswordInput value={password} onChange={setPassword} />
        <Field label="Authenticator or recovery code" htmlFor="tfa-proof">
          <input id="tfa-proof" autoComplete="one-time-code" maxLength={40} value={value} onChange={(event) => setValue(event.target.value)} className={cn(inputClass, "font-mono")} />
        </Field>
        {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
        <button type="submit" className="sr-only">Submit</button>
      </form>
    </Dialog>
  );
}

function RecoveryCodesDialog({ codes, onClose }: { codes: string[]; onClose: () => void }) {
  const text = `AgentFlow recovery codes\nEach code works once.\n\n${codes.join("\n")}\n`;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Save your recovery codes"
      description="Each one signs you in once if you lose your device."
      footer={
        <>
          <button
            type="button"
            onClick={() => {
              downloadFile("agentflow-recovery-codes.txt", text);
              toast({ title: "Recovery codes downloaded" });
            }}
            className={buttonVariants({ variant: "secondary" })}
          >
            <Download size={15} />
            Download
          </button>
          <button type="button" onClick={onClose} className={buttonVariants()}>Done</button>
        </>
      }
    >
      <div className="relative rounded-xl border border-border bg-muted/60 p-4">
        <ul className="space-y-1.5 font-mono text-sm">
          {codes.map((code) => (
            <li key={code}>{code}</li>
          ))}
        </ul>
        <CopyButton value={codes.join("\n")} label="Copy recovery codes" className="absolute right-2 top-2" />
      </div>
      <p className="mt-3 text-xs text-muted-foreground">Previously generated codes no longer work. You won&apos;t be able to see these again.</p>
    </Dialog>
  );
}
