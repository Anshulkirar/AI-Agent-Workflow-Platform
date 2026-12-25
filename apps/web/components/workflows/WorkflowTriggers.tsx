"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, CalendarClock, History, Pencil, Plus, RefreshCw, Trash2, Webhook } from "lucide-react";
import type { Trigger, TriggerEvent, TriggerKind } from "@agentflow/types";
import { buttonVariants } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { CopyButton } from "@/components/ui/CopyButton";
import { Dialog } from "@/components/ui/Dialog";
import { Field, Select, inputClass, textareaClass } from "@/components/ui/Field";
import { EmptyState } from "@/components/ui/PageKit";
import { Switch } from "@/components/ui/Switch";
import { useHydrated } from "@/components/ui/use-hydrated";
import { cn } from "@/lib/cn";
import { usePermissions } from "@/lib/organizations/permissions";
import { toast } from "@/lib/toast";
import { workflowsApi, type TriggerInput } from "@/lib/workflows/api";
import { useWorkflow } from "@/lib/workflows/store";

const presets = [
  { label: "Every 15 minutes", cron: "*/15 * * * *" },
  { label: "Every hour", cron: "0 * * * *" },
  { label: "Every day at 09:00", cron: "0 9 * * *" },
  { label: "Weekdays at 09:00", cron: "0 9 * * 1-5" },
  { label: "Every Monday at 09:00", cron: "0 9 * * 1" },
  { label: "First day of the month", cron: "0 0 1 * *" },
];

const message = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong.");
const dateTime = (iso: string, timeZone?: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", ...(timeZone && { timeZone }) });

/** The address outside systems call. The web server forwards /api/* to the gateway. */
const webhookUrl = (path: string) => `${window.location.origin}/api/v1${path}`;

export function WorkflowTriggers({ workflowId }: { workflowId: string }) {
  const hydrated = useHydrated();
  const workflow = useWorkflow(workflowId);
  const { can } = usePermissions();
  const manage = can("workflows:write");
  const [triggers, setTriggers] = useState<Trigger[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ kind: TriggerKind; trigger?: Trigger } | null>(null);
  const [deleting, setDeleting] = useState<Trigger | null>(null);
  const [secret, setSecret] = useState<{ url: string; value: string } | null>(null);
  const [openHistory, setOpenHistory] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setTriggers(await workflowsApi.triggers(workflowId));
      setLoadError(null);
    } catch (error) {
      setLoadError(message(error));
    }
  }, [workflowId]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (work: () => Promise<unknown>, failure: string) => {
    try {
      await work();
    } catch (error) {
      toast({ tone: "error", title: failure, description: message(error) });
    }
    await load();
  };

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <header className="flex flex-col justify-between gap-3 animate-fade-up sm:flex-row sm:items-end">
        <div>
          <Link href={`/workflows/${workflowId}/builder`} className="inline-flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground">
            <ArrowLeft size={13} />
            {workflow?.name ?? "Workflow"}
          </Link>
          <h1 className="mt-1 text-2xl font-bold tracking-tight">Triggers</h1>
          <p className="mt-1 text-sm text-muted-foreground">Start this workflow on a schedule or from an incoming webhook.</p>
        </div>
        {manage && (
          <div className="flex gap-2">
            <button type="button" onClick={() => setEditing({ kind: "webhook" })} className={buttonVariants({ variant: "secondary" })}>
              <Webhook size={15} />
              Add webhook
            </button>
            <button type="button" onClick={() => setEditing({ kind: "schedule" })} className={buttonVariants()}>
              <Plus size={15} />
              Add schedule
            </button>
          </div>
        )}
      </header>

      {hydrated && workflow && workflow.status !== "active" && (
        <p role="status" className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-sm">
          This workflow is <strong>{workflow.status}</strong>. Triggers only start runs while it is active.
        </p>
      )}

      {loadError ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger/30 p-4 text-sm text-danger">
          {loadError}
          <button type="button" onClick={() => void load()} className={buttonVariants({ variant: "secondary", size: "sm" })}>
            <RefreshCw size={14} />
            Try again
          </button>
        </div>
      ) : triggers === null ? (
        <p role="status" className="py-10 text-center text-sm text-muted-foreground">
          Loading triggers…
        </p>
      ) : triggers.length === 0 ? (
        <EmptyState icon={CalendarClock} title="No triggers yet" description="Without one, this workflow only runs when someone starts it." />
      ) : (
        <ul className="space-y-3">
          {triggers.map((trigger) => {
            const Icon = trigger.type === "schedule" ? CalendarClock : Webhook;
            return (
              <li key={trigger.id} className="rounded-2xl border border-border bg-card p-4 shadow-sm">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="flex size-9 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                    <Icon size={16} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">{trigger.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {trigger.type === "schedule" ? (
                        <>
                          <code className="font-mono">{trigger.cron}</code> · {trigger.timezone}
                          {trigger.nextRunAt && ` · next ${dateTime(trigger.nextRunAt, trigger.timezone!)}`}
                        </>
                      ) : trigger.lastFiredAt ? (
                        `Last delivery ${dateTime(trigger.lastFiredAt)}`
                      ) : (
                        "No deliveries yet"
                      )}
                    </p>
                  </div>
                  <Switch
                    checked={trigger.enabled}
                    disabled={!manage}
                    label={`${trigger.enabled ? "Disable" : "Enable"} ${trigger.name}`}
                    onCheckedChange={(enabled) =>
                      void act(() => workflowsApi.updateTrigger(workflowId, trigger.id, { enabled }), "Couldn't update the trigger")
                    }
                  />
                </div>

                {trigger.webhookPath && hydrated && (
                  <div className="mt-3 flex items-center gap-2 rounded-xl border border-border bg-muted/60 px-3 py-2">
                    <code className="min-w-0 flex-1 break-all font-mono text-xs">{webhookUrl(trigger.webhookPath)}</code>
                    <CopyButton value={webhookUrl(trigger.webhookPath)} label="Copy webhook URL" />
                  </div>
                )}

                <div className="mt-3 flex flex-wrap gap-2 border-t border-border pt-3">
                  <button
                    type="button"
                    aria-expanded={openHistory === trigger.id}
                    onClick={() => setOpenHistory(openHistory === trigger.id ? null : trigger.id)}
                    className={buttonVariants({ variant: "ghost", size: "sm" })}
                  >
                    <History size={14} />
                    History
                  </button>
                  {manage && (
                    <>
                      <button type="button" onClick={() => setEditing({ kind: trigger.type, trigger })} className={buttonVariants({ variant: "ghost", size: "sm" })}>
                        <Pencil size={14} />
                        Edit
                      </button>
                      {trigger.type === "webhook" && (
                        <button
                          type="button"
                          onClick={() =>
                            void act(async () => {
                              const rotated = await workflowsApi.rotateTriggerSecret(workflowId, trigger.id);
                              setSecret({ url: webhookUrl(rotated.webhookPath!), value: rotated.secret! });
                            }, "Couldn't rotate the secret")
                          }
                          className={buttonVariants({ variant: "ghost", size: "sm" })}
                        >
                          <RefreshCw size={14} />
                          New secret
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setDeleting(trigger)}
                        className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "ml-auto text-danger hover:bg-danger-soft hover:text-danger")}
                      >
                        <Trash2 size={14} />
                        Delete
                      </button>
                    </>
                  )}
                </div>

                {openHistory === trigger.id && <TriggerHistory workflowId={workflowId} triggerId={trigger.id} />}
              </li>
            );
          })}
        </ul>
      )}

      {editing && (
        <TriggerDialog
          kind={editing.kind}
          trigger={editing.trigger}
          onClose={() => setEditing(null)}
          onSubmit={async (values) => {
            if (editing.trigger) await workflowsApi.updateTrigger(workflowId, editing.trigger.id, values);
            else {
              const created = await workflowsApi.createTrigger(workflowId, { type: editing.kind, ...values });
              if (created.secret) setSecret({ url: webhookUrl(created.webhookPath!), value: created.secret });
            }
            setEditing(null);
            await load();
          }}
        />
      )}

      {secret && <SecretDialog {...secret} onClose={() => setSecret(null)} />}

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete “${deleting?.name ?? "trigger"}”?`}
        description="It stops starting runs, and its history is deleted. Runs it already started are kept."
        confirmLabel="Delete trigger"
        onConfirm={() => {
          if (deleting) void act(() => workflowsApi.deleteTrigger(workflowId, deleting.id), "Couldn't delete the trigger");
          setDeleting(null);
        }}
      />
    </div>
  );
}

function TriggerHistory({ workflowId, triggerId }: { workflowId: string; triggerId: string }) {
  const [events, setEvents] = useState<TriggerEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    const load = () =>
      workflowsApi.triggerEvents(workflowId, triggerId).then(
        (next) => {
          if (!current) return;
          setEvents(next);
          setError(null);
        },
        (failure: unknown) => current && setError(message(failure)),
      );
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [workflowId, triggerId]);

  if (error) return <p role="alert" className="mt-3 text-xs text-danger">{error}</p>;
  if (!events) return <p role="status" className="mt-3 text-xs text-muted-foreground">Loading history…</p>;
  if (!events.length) return <p className="mt-3 text-xs text-muted-foreground">This trigger has not fired yet.</p>;

  return (
    <ul className="mt-3 divide-y divide-border rounded-xl border border-border text-xs">
      {events.map((event) => {
        const outcome = event.status === "dispatched" ? (event.runStatus ?? "queued") : event.status;
        const detail = event.runError ?? event.reason;
        return (
          <li key={event.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
            <span className="tabular-nums text-muted-foreground">{dateTime(event.createdAt)}</span>
            <span
              className={cn(
                "rounded-md px-1.5 py-0.5 font-semibold capitalize",
                outcome === "completed" ? "bg-success-soft text-success" : outcome === "failed" ? "bg-danger-soft text-danger" : "bg-muted text-muted-foreground",
              )}
            >
              {outcome}
            </span>
            {detail && <span className="min-w-0 flex-1 truncate text-muted-foreground" title={detail}>{detail}</span>}
            {event.runId && (
              <Link href={`/runs/${event.runId}`} className="ml-auto font-semibold text-primary hover:underline">
                View run
              </Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function TriggerDialog({
  kind,
  trigger,
  onClose,
  onSubmit,
}: {
  kind: TriggerKind;
  trigger?: Trigger;
  onClose: () => void;
  onSubmit: (values: TriggerInput) => Promise<void>;
}) {
  const [name, setName] = useState(trigger?.name ?? "");
  const [cron, setCron] = useState(trigger?.cron ?? "0 9 * * *");
  const [timezone, setTimezone] = useState(trigger?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [input, setInput] = useState(JSON.stringify(trigger?.input ?? {}, null, 2));
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const zones = [...new Set(["UTC", timezone, ...Intl.supportedValuesOf("timeZone")])];
  const preset = presets.find((item) => item.cron === cron)?.cron ?? "custom";

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(input || "{}");
    } catch {
      return setFailure("Input must be valid JSON.");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return setFailure("Input must be a JSON object.");
    if (!name.trim()) return setFailure("Give the trigger a name.");
    setSaving(true);
    setFailure(null);
    try {
      await onSubmit({ name: name.trim(), input: parsed as Record<string, unknown>, ...(kind === "schedule" && { cron, timezone }) });
    } catch (error) {
      setFailure(message(error));
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`${trigger ? "Edit" : "Add"} ${kind}`}
      description={kind === "schedule" ? "Runs can be at most once a minute." : "Requests must be signed with the webhook's secret."}
      footer={
        <>
          <button type="button" onClick={onClose} className={buttonVariants({ variant: "secondary" })}>
            Cancel
          </button>
          <button type="button" onClick={() => void submit()} disabled={saving} className={buttonVariants()}>
            {saving ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <form noValidate onSubmit={submit} className="space-y-4">
        <Field label="Name" htmlFor="trigger-name">
          <input id="trigger-name" autoFocus value={name} maxLength={100} onChange={(event) => setName(event.target.value)} className={inputClass} />
        </Field>
        {kind === "schedule" && (
          <>
            <Field label="Repeats" htmlFor="trigger-preset">
              <Select id="trigger-preset" value={preset} onChange={(event) => setCron(event.target.value === "custom" ? "" : event.target.value)}>
                {presets.map((item) => (
                  <option key={item.cron} value={item.cron}>
                    {item.label}
                  </option>
                ))}
                <option value="custom">Custom</option>
              </Select>
            </Field>
            <Field label="Cron expression" htmlFor="trigger-cron" hint="minute hour day month weekday">
              <input id="trigger-cron" value={cron} onChange={(event) => setCron(event.target.value)} className={cn(inputClass, "font-mono")} />
            </Field>
            <Field label="Time zone" htmlFor="trigger-zone">
              <Select id="trigger-zone" value={timezone} onChange={(event) => setTimezone(event.target.value)}>
                {zones.map((zone) => (
                  <option key={zone}>{zone}</option>
                ))}
              </Select>
            </Field>
          </>
        )}
        <Field
          label="Input (JSON)"
          htmlFor="trigger-input"
          hint={kind === "webhook" ? "Used only when a request has no body." : "Passed to every run."}
        >
          <textarea id="trigger-input" rows={4} value={input} onChange={(event) => setInput(event.target.value)} className={cn(textareaClass, "font-mono text-xs")} />
        </Field>
        {failure && (
          <p role="alert" className="text-xs font-medium text-danger">
            {failure}
          </p>
        )}
        <button type="submit" className="sr-only">
          Save
        </button>
      </form>
    </Dialog>
  );
}

/** The one time a webhook secret is visible. */
function SecretDialog({ url, value, onClose }: { url: string; value: string; onClose: () => void }) {
  const example = `BODY='{"hello":"world"}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | sed 's/^.* //')
curl -X POST ${url} \\
  -H "Content-Type: application/json" \\
  -H "X-AgentFlow-Timestamp: $TS" \\
  -H "X-AgentFlow-Signature: sha256=$SIG" \\
  -d "$BODY"`;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Copy the signing secret"
      description="It is shown only now. Store it where the sender can read it."
      footer={
        <button type="button" onClick={onClose} className={buttonVariants()}>
          I&apos;ve saved it
        </button>
      }
    >
      <div className="space-y-4">
        <div className="flex items-center gap-2 rounded-xl border border-border bg-muted/60 p-3">
          <code className="min-w-0 flex-1 break-all font-mono text-xs">{value}</code>
          <CopyButton value={value} label="Copy signing secret" />
        </div>
        <pre className="overflow-x-auto rounded-xl border border-border bg-muted/60 p-3 font-mono text-[11px] leading-5">{example}</pre>
      </div>
    </Dialog>
  );
}
