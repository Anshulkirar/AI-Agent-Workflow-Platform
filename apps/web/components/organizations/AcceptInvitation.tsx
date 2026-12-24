"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { InvitationPreview } from "@agentflow/types";
import { buttonVariants } from "@/components/ui/button";
import { authClient } from "@/lib/auth/client";
import { errorMessage, organizationsApi } from "@/lib/organizations/api";
import { openWorkspace } from "@/lib/organizations/switch";

export function AcceptInvitation({ token, email }: { token: string; email: string }) {
  const [invitation, setInvitation] = useState<InvitationPreview | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    organizationsApi.lookupInvitation(token).then(setInvitation, (cause) => setError(errorMessage(cause)));
  }, [token]);

  const accept = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const { organizationId } = await organizationsApi.acceptInvitation(token);
      const joined = (await organizationsApi.list()).find((organization) => organization.id === organizationId);
      openWorkspace(joined!.workspaces.find((workspace) => !workspace.archivedAt)!.id);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  };

  const switchAccount = async () => {
    await authClient.logout().catch(() => undefined);
    window.location.assign(`/login?next=${encodeURIComponent(`/invite/${token}`)}`);
  };

  const wrongAccount = invitation !== null && invitation.email !== email;

  return (
    <div className="w-full max-w-md space-y-4 rounded-2xl border border-border bg-card p-6">
      <h1 className="text-xl font-bold tracking-tight">
        {invitation ? `Join ${invitation.organizationName}` : "Invitation"}
      </h1>
      {invitation && (
        <p className="text-sm text-muted-foreground">
          {invitation.email} is invited as <span className="font-semibold text-foreground">{invitation.role}</span>.
          {wrongAccount && ` You're signed in as ${email}.`}
        </p>
      )}
      {!invitation && !error && <p className="text-sm text-muted-foreground">Checking the invitation…</p>}
      {error && (
        <p role="alert" className="text-sm font-medium text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {invitation && !wrongAccount && (
          <button type="button" onClick={accept} disabled={busy} className={buttonVariants()}>
            {busy ? "Joining…" : "Accept invitation"}
          </button>
        )}
        {wrongAccount && (
          <button type="button" onClick={switchAccount} className={buttonVariants()}>
            Sign in with another account
          </button>
        )}
        <Link href="/dashboard" className={buttonVariants({ variant: "secondary" })}>
          Go to dashboard
        </Link>
      </div>
    </div>
  );
}
