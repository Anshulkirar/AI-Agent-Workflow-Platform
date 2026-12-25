"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { buttonVariants } from "@/components/ui/button";
import { Dialog } from "@/components/ui/Dialog";
import { Field, Select, inputClass, textareaClass } from "@/components/ui/Field";
import { toast } from "@/lib/toast";
import { PlatformError, platform, useAdminData, type Page } from "./api";

export type Action = {
  title: string;
  description?: ReactNode;
  /** The exact text to type before the button works. */
  confirm?: string;
  submitLabel: string;
  done: string;
  /** Extra inputs, shown above the reason. */
  fields?: ReactNode;
  run: (input: { reason: string; confirm: string }) => Promise<unknown>;
};

/**
 * Every change goes through this: it asks why, makes destructive ones typed out, and asks for the
 * password and authenticator code when the server wants them again.
 */
export function ActionDialog({ action, onClose, onDone }: { action: Action; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState("");
  const [needsAuth, setNeedsAuth] = useState(false);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (needsAuth) {
        await platform("POST", "admin/elevate", { password, ...(/^\d{6}$/.test(code) ? { code } : { recoveryCode: code }) });
        setNeedsAuth(false);
        setCode("");
      }
      await action.run({ reason, confirm });
      toast({ title: action.done, tone: "success" });
      onDone();
      onClose();
    } catch (failure) {
      if (failure instanceof PlatformError && failure.code === "REAUTH_REQUIRED") {
        setNeedsAuth(true);
        setError(failure.message);
      } else {
        setError(failure instanceof Error ? failure.message : "Something went wrong.");
        // A refund or cancellation may have got partway, so show what is true now.
        onDone();
      }
    } finally {
      setBusy(false);
    }
  };

  const ready = reason.trim().length >= 5 && (!action.confirm || confirm === action.confirm) && (!needsAuth || (password && code));

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title={action.title} description={action.description}>
      <form onSubmit={submit} className="space-y-4 overflow-y-auto px-6 py-5">
        {action.fields}
        <Field label="Reason (recorded in the audit log)" htmlFor="action-reason">
          <textarea id="action-reason" rows={2} value={reason} onChange={(event) => setReason(event.target.value)} className={textareaClass} />
        </Field>
        {action.confirm && (
          <Field label={`Type ${action.confirm} to confirm`} htmlFor="action-confirm">
            <input id="action-confirm" autoComplete="off" value={confirm} onChange={(event) => setConfirm(event.target.value)} className={inputClass} />
          </Field>
        )}
        {needsAuth && (
          <div className="space-y-3 rounded-xl border border-primary/20 bg-primary-soft/50 p-3">
            <Field label="Your password" htmlFor="action-password">
              <input id="action-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} className={inputClass} />
            </Field>
            <Field label="Authenticator or recovery code" htmlFor="action-code">
              <input id="action-code" autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value.trim())} className={inputClass} />
            </Field>
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm font-medium text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={buttonVariants({ variant: "secondary" })}>
            Cancel
          </button>
          <button type="submit" disabled={busy || !ready} className={buttonVariants()}>
            {busy ? "Working…" : needsAuth ? "Verify and continue" : action.submitLabel}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export const smallButton = buttonVariants({ variant: "secondary", size: "sm" });
export const money = (minor: number, currency = "USD") => new Intl.NumberFormat("en-US", { style: "currency", currency }).format(minor / 100);
export const when = (value: string | null) => (value ? new Date(value).toLocaleString() : "—");

export type Filter = { key: string; label: string; options: string[] };

/** A searchable, filterable table that pages through the server's results. */
export function ListSection<T extends { id: string }>({
  path,
  searchLabel,
  filters = [],
  columns,
  actions,
}: {
  path: string;
  searchLabel: string;
  filters?: Filter[];
  columns: [string, (row: T) => ReactNode][];
  actions?: (row: T, reload: () => void) => ReactNode;
}) {
  const [query, setQuery] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ page: String(page), ...Object.fromEntries(Object.entries(query).filter(([, value]) => value)) });
  const { data, error, loading, reload } = useAdminData<Page<T>>(`${path}?${params}`);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const update = (key: string, value: string) => {
    setQuery((current) => ({ ...current, [key]: value }));
    setPage(1);
  };

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          update("q", search.trim());
        }}
      >
        <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder={searchLabel} aria-label={searchLabel} className={`${inputClass} max-w-xs`} />
        <button type="submit" className={smallButton}>
          Search
        </button>
        {filters.map((filter) => (
          <Select key={filter.key} aria-label={filter.label} value={query[filter.key] ?? ""} onChange={(event) => update(filter.key, event.target.value)} className="w-44">
            <option value="">{filter.label}: all</option>
            {filter.options.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </Select>
        ))}
      </form>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}{" "}
          <button type="button" onClick={reload} className="font-semibold underline">
            Try again
          </button>
        </p>
      ) : !data ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <div className={`overflow-x-auto ${loading ? "opacity-60" : ""}`}>
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground">
                  {columns.map(([label]) => (
                    <th key={label} className="py-1 pr-4 font-medium">
                      {label}
                    </th>
                  ))}
                  {actions && <th />}
                </tr>
              </thead>
              <tbody>
                {data.items.map((row) => (
                  <tr key={row.id} className="border-t border-border align-top">
                    {columns.map(([label, render]) => (
                      <td key={label} className="py-2 pr-4">
                        {render(row)}
                      </td>
                    ))}
                    {actions && (
                      <td className="py-2">
                        <div className="flex justify-end gap-2">{actions(row, reload)}</div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.items.length === 0 && <p className="text-sm text-muted-foreground">Nothing matches.</p>}
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {data.total} result{data.total === 1 ? "" : "s"} · page {data.page} of {pages}
            </span>
            <span className="flex gap-2">
              <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)} className={smallButton}>
                Previous
              </button>
              <button type="button" disabled={page >= pages} onClick={() => setPage(page + 1)} className={smallButton}>
                Next
              </button>
            </span>
          </div>
        </>
      )}
    </section>
  );
}
