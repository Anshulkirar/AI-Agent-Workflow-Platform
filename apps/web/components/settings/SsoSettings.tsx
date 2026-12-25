"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { BadgeCheck, LoaderCircle, Trash2 } from "lucide-react";
import type { SsoConnectionInput, SsoProvider, SsoSettings as Settings } from "@agentflow/types";
import { buttonVariants } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Field, Select, inputClass, textareaClass } from "@/components/ui/Field";
import { Switch } from "@/components/ui/Switch";
import { errorMessage, organizationsApi } from "@/lib/organizations/api";
import { useOrganization } from "@/lib/organizations/context";
import { usePermissions } from "@/lib/organizations/permissions";
import { toast } from "@/lib/toast";
import { DemoNote, Section, SettingsHeader } from "./SettingsKit";

const PROVIDERS: Record<SsoProvider, string> = {
  google: "Google Workspace (OpenID Connect)",
  microsoft: "Microsoft Entra ID (OpenID Connect)",
  saml: "SAML 2.0",
};

export function SsoSettings() {
  const { organization } = useOrganization();
  const allowed = usePermissions().can("owners:manage");
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = organization.id;

  const load = useCallback(() => {
    organizationsApi.sso(id).then(setSettings, (reason: unknown) => setError(errorMessage(reason)));
  }, [id]);
  useEffect(() => {
    if (allowed) load();
  }, [allowed, load]);

  /** Runs a change and shows the new state, or why it was refused. */
  const run = async (work: () => Promise<Settings | void>, done: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await work();
      if (next) setSettings(next);
      else load();
      toast({ title: done, tone: "success" });
      return true;
    } catch (reason) {
      setError(errorMessage(reason));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SettingsHeader
        title="Single sign-on"
        description={<>Let people sign in to {organization.name} with your identity provider.</>}
      />
      {!allowed ? (
        <DemoNote>Only an owner of this organization can manage single sign-on.</DemoNote>
      ) : (
        <>
          {error && (
            <p role="alert" className="rounded-xl border border-danger/30 px-3.5 py-3 text-sm text-danger">
              {error}
            </p>
          )}
          {settings ? (
            <>
              <Domains settings={settings} organizationId={id} busy={busy} run={run} />
              <Connection
                key={JSON.stringify(settings.connection)}
                settings={settings}
                organizationId={id}
                busy={busy}
                run={run}
              />
            </>
          ) : (
            !error && <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
          )}
        </>
      )}
    </>
  );
}

type Props = {
  settings: Settings;
  organizationId: string;
  busy: boolean;
  run: (work: () => Promise<Settings | void>, done: string) => Promise<boolean>;
};

function Domains({ settings, organizationId, busy, run }: Props) {
  const [domain, setDomain] = useState("");
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => organizationsApi.addSsoDomain(organizationId, domain), "Domain added")) setDomain("");
  };

  return (
    <Section
      title="Verified domains"
      description="Only email addresses on domains you've proven you own can sign in with SSO."
    >
      <ul className="divide-y divide-border">
        {settings.domains.map((entry) => (
          <li key={entry.id} className="space-y-2 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{entry.domain}</span>
              {entry.verified ? (
                <span className="flex items-center gap-1 text-xs font-semibold text-success">
                  <BadgeCheck size={14} /> Verified
                </span>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => run(() => organizationsApi.verifySsoDomain(organizationId, entry.id), "Domain verified")}
                  className={buttonVariants({ variant: "secondary", size: "sm" })}
                >
                  Check DNS record
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                aria-label={`Remove ${entry.domain}`}
                onClick={() => run(() => organizationsApi.removeSsoDomain(organizationId, entry.id), "Domain removed")}
                className={buttonVariants({ variant: "secondary", size: "sm", className: "ml-auto" })}
              >
                <Trash2 size={13} />
              </button>
            </div>
            {!entry.verified && (
              <div className="rounded-xl bg-muted/60 p-3 text-xs">
                <p className="text-muted-foreground">Add this TXT record in your DNS settings:</p>
                <p className="mt-1 break-all font-mono">{entry.recordName}</p>
                <p className="break-all font-mono">{entry.recordValue}</p>
              </div>
            )}
          </li>
        ))}
      </ul>
      <form onSubmit={add} className="mt-3 flex gap-2">
        <input
          value={domain}
          onChange={(event) => setDomain(event.target.value)}
          placeholder="example.com"
          aria-label="Domain"
          className={inputClass}
        />
        <button type="submit" disabled={busy || !domain.trim()} className={buttonVariants({ size: "sm" })}>
          Add domain
        </button>
      </form>
    </Section>
  );
}

function Connection({ settings, organizationId, busy, run }: Props) {
  const saved = settings.connection;
  const [form, setForm] = useState({
    provider: saved?.provider ?? ("google" as SsoProvider),
    enabled: saved?.enabled ?? false,
    autoProvision: saved?.autoProvision ?? false,
    defaultRole: saved?.defaultRole ?? ("member" as const),
    clientId: saved?.clientId ?? "",
    clientSecret: "",
    tenantId: saved?.tenantId ?? "",
    idpEntityId: saved?.idpEntityId ?? "",
    idpSsoUrl: saved?.idpSsoUrl ?? "",
    idpCertificate: saved?.idpCertificate ?? "",
  });
  const [removing, setRemoving] = useState(false);
  const set = (patch: Partial<typeof form>) => setForm((current) => ({ ...current, ...patch }));
  const saml = form.provider === "saml";
  const unavailable = saml ? !settings.samlAllowed : !settings.oidcAvailable;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const input: SsoConnectionInput = { ...form, clientSecret: form.clientSecret || undefined };
    void run(() => organizationsApi.saveSso(organizationId, input), "Single sign-on saved");
  };

  const text = (key: "clientId" | "clientSecret" | "tenantId" | "idpEntityId" | "idpSsoUrl", label: string, hint?: string) => (
    <Field label={label} htmlFor={`sso-${key}`} hint={hint}>
      <input
        id={`sso-${key}`}
        type={key === "clientSecret" ? "password" : "text"}
        autoComplete="off"
        value={form[key]}
        onChange={(event) => set({ [key]: event.target.value })}
        className={inputClass}
      />
    </Field>
  );

  return (
    <Section title="Identity provider" description="Register AgentFlow with your provider, then enter its details here.">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Provider">
          <Select value={form.provider} onChange={(event) => set({ provider: event.target.value as SsoProvider })}>
            {Object.entries(PROVIDERS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>

        <div className="space-y-1 rounded-xl bg-muted/60 p-3 text-xs">
          <p className="text-muted-foreground">Give your provider {saml ? "these values" : "this redirect URI"}:</p>
          {saml ? (
            <>
              <p className="break-all">ACS URL: <span className="font-mono">{settings.serviceProvider.samlAcsUrl}</span></p>
              <p className="break-all">Entity ID: <span className="font-mono">{settings.serviceProvider.samlEntityId}</span></p>
            </>
          ) : (
            <p className="break-all font-mono">{settings.serviceProvider.redirectUri}</p>
          )}
        </div>

        {unavailable && (
          <DemoNote>
            {saml
              ? "SAML single sign-on is part of the Enterprise plan."
              : "This server has no SSO_ENCRYPTION_KEY set, so client secrets can't be stored."}
          </DemoNote>
        )}

        {saml ? (
          <>
            {text("idpEntityId", "Identity provider entity ID")}
            {text("idpSsoUrl", "Sign-in URL")}
            <Field label="Signing certificate" htmlFor="sso-certificate">
              <textarea
                id="sso-certificate"
                rows={6}
                value={form.idpCertificate}
                onChange={(event) => set({ idpCertificate: event.target.value })}
                placeholder="-----BEGIN CERTIFICATE-----"
                className={`${textareaClass} font-mono text-xs`}
              />
            </Field>
          </>
        ) : (
          <>
            {form.provider === "microsoft" && text("tenantId", "Directory (tenant) ID")}
            {text("clientId", "Client ID")}
            {text("clientSecret", "Client secret", saved?.hasClientSecret ? "Stored. Leave empty to keep it." : undefined)}
          </>
        )}

        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium">Add new people automatically</p>
            <p className="text-xs text-muted-foreground">
              Anyone your provider signs in on a verified domain joins. Off: they need an invitation.
            </p>
          </div>
          <Switch
            label="Add new people automatically"
            checked={form.autoProvision}
            onCheckedChange={(autoProvision) => set({ autoProvision })}
          />
        </div>
        {form.autoProvision && (
          <Field label="Role for new people">
            <Select value={form.defaultRole} onChange={(event) => set({ defaultRole: event.target.value as "member" | "viewer" })}>
              <option value="member">Member</option>
              <option value="viewer">Viewer</option>
            </Select>
          </Field>
        )}
        <div className="flex items-center justify-between gap-4">
          <p className="text-sm font-medium">Single sign-on enabled</p>
          <Switch label="Single sign-on enabled" checked={form.enabled} onCheckedChange={(enabled) => set({ enabled })} />
        </div>

        <div className="flex justify-end gap-2">
          {saved && (
            <button type="button" disabled={busy} onClick={() => setRemoving(true)} className={buttonVariants({ variant: "secondary", size: "sm" })}>
              Remove
            </button>
          )}
          <button type="submit" disabled={busy || unavailable} className={buttonVariants({ size: "sm" })}>
            Save
          </button>
        </div>
      </form>
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        onConfirm={() => {
          setRemoving(false);
          void run(() => organizationsApi.deleteSso(organizationId), "Single sign-on removed");
        }}
        title="Remove single sign-on?"
        description="People will no longer be able to sign in through this provider. Memberships are kept."
        confirmLabel="Remove"
      />
    </Section>
  );
}
