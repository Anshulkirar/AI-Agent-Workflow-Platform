"use client";

import { useState, type FormEvent } from "react";
import { buttonVariants } from "@/components/ui/button";
import { Field, inputClass } from "@/components/ui/Field";
import { errorMessage, organizationsApi } from "@/lib/organizations/api";
import { openWorkspace } from "@/lib/organizations/switch";

/** Creates an organization (which comes with a first workspace) and opens it. */
export function CreateOrganizationForm() {
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const organization = await organizationsApi.create(name);
      openWorkspace(organization.workspaces[0]!.id);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  };

  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-3 sm:flex-row sm:items-start">
      <Field label="Organization name" htmlFor="new-org-name" error={error} className="flex-1">
        <input
          id="new-org-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Acme Inc."
          aria-invalid={error ? true : undefined}
          className={inputClass}
        />
      </Field>
      <button type="submit" disabled={busy || name.trim().length < 2} className={buttonVariants({ className: "sm:mt-6.5" })}>
        {busy ? "Creating…" : "Create organization"}
      </button>
    </form>
  );
}
