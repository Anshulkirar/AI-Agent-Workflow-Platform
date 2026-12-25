"use client";

import { useState } from "react";
import { CircleAlert, FlaskConical, KeyRound, ShieldCheck, Unplug } from "lucide-react";
import type { OAuthIntegration } from "@agentflow/types";
import { ToolIcon } from "@/components/tools/ToolVisuals";
import { buttonVariants } from "@/components/ui/button";
import { Dialog } from "@/components/ui/Dialog";
import { RelativeTime } from "@/components/ui/RelativeTime";
import { Switch } from "@/components/ui/Switch";
import type { IntegrationDefinition } from "@/lib/integrations/catalog";
import { oauthApi } from "@/lib/integrations/oauth";
import { toast } from "@/lib/toast";

export function OAuthSheet({
  definition,
  integration,
  open,
  onOpenChange,
  onChanged,
  onDisconnect,
}: {
  definition: IntegrationDefinition;
  /** Undefined while loading, or when AgentFlow has no OAuth support for this service. */
  integration?: OAuthIntegration;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChanged: () => Promise<unknown>;
  onDisconnect: () => void;
}) {
  const connection = integration?.connection;
  const permissions = integration?.permissions ?? [];
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  // Until the user touches a switch: what's granted now, or everything that isn't sending or writing.
  const selected = chosen ?? connection?.scopes ?? permissions.filter((item) => item.required).map((item) => item.key);
  const unavailable = !integration?.configured;

  const run = async (work: () => Promise<void>, failure: string) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast({ tone: "error", title: failure, description: error instanceof Error ? error.message : undefined });
      setBusy(false);
    }
  };

  // Leaves the app: the provider sends the browser back to /integrations/callback.
  const connect = () =>
    run(async () => {
      const { url } = await oauthApi.authorize(definition.id, selected);
      window.location.assign(url);
    }, `Couldn't start ${definition.name} sign-in`);

  const test = () =>
    run(async () => {
      const result = await oauthApi.test(definition.id);
      await onChanged();
      setBusy(false);
      toast(
        result.ok
          ? { title: `${definition.name} is healthy` }
          : { tone: "error", title: `${definition.name} test failed`, description: result.error ?? undefined },
      );
    }, `Couldn't test ${definition.name}`);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      variant="sheet"
      title={
        <span className="flex items-center gap-3">
          <ToolIcon tool={definition} size="sm" />
          <span>{connection ? definition.name : `Connect ${definition.name}`}</span>
        </span>
      }
      footer={
        <>
          {connection && (
            <>
              <button
                type="button"
                onClick={onDisconnect}
                disabled={busy}
                className={buttonVariants({ variant: "ghost", className: "mr-auto text-danger hover:bg-danger-soft hover:text-danger" })}
              >
                <Unplug size={15} />
                Disconnect
              </button>
              <button type="button" onClick={() => void test()} disabled={busy || unavailable} className={buttonVariants({ variant: "secondary" })}>
                <FlaskConical size={15} />
                Test
              </button>
            </>
          )}
          <button type="button" onClick={() => void connect()} disabled={busy || unavailable} className={buttonVariants()}>
            <KeyRound size={15} />
            {connection ? "Reconnect" : `Authorize ${definition.name}`}
          </button>
        </>
      }
    >
      <div className="space-y-5 text-sm">
        {!integration ? (
          <p className="text-muted-foreground">Sign-in with {definition.name} isn&apos;t available yet.</p>
        ) : !integration.configured ? (
          <p role="status" className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5">
            Your administrator hasn&apos;t set up {definition.name} on this server. See <code className="font-mono text-xs">docs/oauth-integrations.md</code>.
          </p>
        ) : (
          <>
            {connection?.status === "error" && (
              <p role="alert" className="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger-soft p-3.5 text-danger">
                <CircleAlert size={16} className="mt-0.5 shrink-0" />
                {connection.error}
              </p>
            )}
            {connection ? (
              <p>
                Connected as <strong>{connection.accountName}</strong> <RelativeTime iso={connection.connectedAt} />.
                {connection.lastTestedAt && (
                  <>
                    {" "}
                    Last tested <RelativeTime iso={connection.lastTestedAt} />.
                  </>
                )}
              </p>
            ) : (
              <p className="text-muted-foreground">You&apos;ll sign in at {definition.name} and approve access, then come back here.</p>
            )}

            <section aria-labelledby="oauth-permissions">
              <h3 id="oauth-permissions" className="mb-2 flex items-center gap-2 font-semibold">
                <ShieldCheck size={15} className="text-primary" />
                Permissions
              </h3>
              {permissions.length === 0 ? (
                <p className="text-muted-foreground">You choose what to share on {definition.name}&apos;s own consent screen.</p>
              ) : (
                <ul className="divide-y divide-border rounded-xl border border-border">
                  {permissions.map((item) => (
                    <li key={item.key} className="flex items-center justify-between gap-3 px-3.5 py-3">
                      <div>
                        <p className="font-medium">{item.label}</p>
                        <p className="text-xs text-muted-foreground">{item.description}</p>
                      </div>
                      <Switch
                        size="sm"
                        label={item.label}
                        disabled={item.required}
                        checked={item.required || selected.includes(item.key)}
                        onCheckedChange={(on) => setChosen(on ? [...selected, item.key] : selected.filter((key) => key !== item.key))}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {connection && permissions.some((item) => !item.required) && (
                <p className="mt-2 text-xs text-muted-foreground">Reconnect to apply a change.</p>
              )}
            </section>
          </>
        )}
      </div>
    </Dialog>
  );
}
