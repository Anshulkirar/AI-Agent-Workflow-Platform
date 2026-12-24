"use client";

import { useState, type FormEvent } from "react";
import { Check, LoaderCircle } from "lucide-react";
import { ConfigField } from "@/components/agents/builder/ConfigField";
import { buttonVariants } from "@/components/ui/button";
import { Field, inputClass, textareaClass } from "@/components/ui/Field";
import { cn } from "@/lib/cn";
import type { NodeConfigValue } from "@/lib/agents/types";
import type { DefinitionField, Tool, ToolDefinition, ToolSettings } from "@/lib/tools/types";

const DEFAULT_SCHEMA = '{\n  "type": "object",\n  "properties": {\n    "query": { "type": "string" }\n  }\n}';

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The form a catalogue entry asks for, to connect it or to edit a connection. Secrets live only in
 * this component's state until they are submitted; saved ones are never sent to the browser.
 */
export function ToolForm({
  definition,
  tool,
  submitLabel,
  onSubmit,
}: {
  definition: ToolDefinition;
  tool?: Tool;
  submitLabel: string;
  onSubmit: (settings: ToolSettings) => Promise<void>;
}) {
  const custom = definition.id === "custom-tool";
  const initial = (field: DefinitionField): NodeConfigValue =>
    field.secret ? "" : ((tool?.config[field.key] as NodeConfigValue | undefined) ?? field.defaultValue ?? "");
  const stored = (field: DefinitionField) => Boolean(field.secret && tool?.credentialFields.includes(field.key));

  const [name, setName] = useState(tool?.name ?? (custom ? "" : definition.name));
  const [description, setDescription] = useState(tool?.description ?? (custom ? "" : definition.description));
  const [schema, setSchema] = useState(() => (tool ? JSON.stringify(tool.inputSchema, null, 2) : DEFAULT_SCHEMA));
  const [values, setValues] = useState<Record<string, NodeConfigValue>>(() =>
    Object.fromEntries(definition.fields.map((field) => [field.key, initial(field)])),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const validate = () => {
    const found: Record<string, string> = {};
    if (!name.trim()) found.name = "Give the tool a name.";
    if (custom && !description.trim()) found.description = "Describe what it does — agents read this.";
    if (custom && !parseObject(schema)) found.schema = "Enter a JSON object.";
    for (const field of definition.fields) {
      const value = String(values[field.key] ?? "").trim();
      if (!value) {
        if (field.required && !stored(field)) found[field.key] = `${field.label} is required.`;
      } else if (field.key === "headers" && !parseObject(value)) found[field.key] = "Headers must be a JSON object.";
      else if (field.key === "url" && !/^https:\/\/\S+$/i.test(value)) found[field.key] = "Enter a URL starting with https://.";
    }
    return found;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const found = validate();
    setErrors(found);
    if (Object.keys(found).length) return;

    const config: Record<string, unknown> = { ...tool?.config };
    const credentials: Record<string, string> = {};
    for (const field of definition.fields) {
      const value = values[field.key];
      if (field.secret) {
        // Blank means "keep what is saved".
        if (String(value).trim()) credentials[field.key] = String(value).trim();
      } else if (value === "") delete config[field.key];
      else config[field.key] = value;
    }

    setSaving(true);
    setFailure(null);
    try {
      await onSubmit({
        name: name.trim(),
        description: description.trim(),
        config,
        ...(Object.keys(credentials).length ? { credentials } : {}),
        ...(custom ? { inputSchema: parseObject(schema)! } : {}),
      });
      setValues((current) => ({
        ...current,
        ...Object.fromEntries(definition.fields.filter((field) => field.secret).map((field) => [field.key, ""])),
      }));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not save the tool.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form noValidate onSubmit={(event) => void submit(event)} className="grid gap-5 md:grid-cols-2">
      <Field label="Name *" htmlFor="tool-name" error={errors.name}>
        <input id="tool-name" value={name} onChange={(event) => setName(event.target.value)} className={inputClass} />
      </Field>
      <Field label={custom ? "Description *" : "Description"} htmlFor="tool-description" error={errors.description} hint="Agents read this to decide when to call the tool.">
        <input id="tool-description" value={description} onChange={(event) => setDescription(event.target.value)} className={inputClass} />
      </Field>

      {definition.fields.map((field) => (
        <div key={field.key} className={cn((field.type === "textarea" || field.type === "switch") && "md:col-span-2")}>
          <ConfigField
            idPrefix="tool"
            field={{
              ...field,
              defaultValue: field.defaultValue ?? "",
              placeholder: stored(field) ? "Saved — leave blank to keep" : field.placeholder,
              // Secret text areas (headers) are encrypted like passwords.
              hint: stored(field) && field.type === "textarea" ? "Saved and encrypted. Leave blank to keep." : field.hint,
            }}
            value={values[field.key]}
            onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
            error={errors[field.key]}
            required={field.required}
          />
        </div>
      ))}

      {custom && (
        <div className="md:col-span-2">
          <Field label="Input schema (JSON Schema)" htmlFor="tool-schema" error={errors.schema} hint="The arguments agents pass on POST, PUT and PATCH.">
            <textarea id="tool-schema" rows={7} spellCheck={false} value={schema} onChange={(event) => setSchema(event.target.value)} className={cn(textareaClass, "font-mono text-xs")} />
          </Field>
        </div>
      )}

      {failure && (
        <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger md:col-span-2">
          {failure}
        </p>
      )}
      <div className="flex justify-end border-t border-border pt-5 md:col-span-2">
        <button type="submit" disabled={saving} className={buttonVariants({ className: "min-w-40" })}>
          {saving ? <LoaderCircle size={16} className="animate-spin" /> : <Check size={16} />}
          {saving ? "Saving…" : submitLabel}
        </button>
      </div>
    </form>
  );
}
