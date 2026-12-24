"use client";

import Link from "next/link";
import { ArrowUpRight, Check, FileText, X } from "lucide-react";
import { Field, Slider } from "@/components/ui/Field";
import { cn } from "@/lib/cn";
import { useKnowledgeDocs } from "@/lib/knowledge/store";
import type { StepProps } from "./wizard-config";

export function KnowledgeStep({ draft, update }: StepProps) {
  const docs = useKnowledgeDocs();
  const missing = docs.length ? draft.knowledge.filter((id) => !docs.some((doc) => doc.id === id)) : [];

  const toggle = (id: string) =>
    update((current) => ({
      knowledge: current.knowledge.includes(id)
        ? current.knowledge.filter((item) => item !== id)
        : [...current.knowledge, id],
    }));

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">
        Sources added in this workspace. Upload files or add websites in{" "}
        <Link href="/knowledge" target="_blank" className="inline-flex items-center gap-0.5 font-semibold text-primary hover:underline">
          Knowledge
          <ArrowUpRight size={12} />
        </Link>
      </p>

      {missing.map((id) => (
        <p key={id} className="flex items-center justify-between gap-3 rounded-xl border border-border px-3 py-2 text-xs text-muted-foreground">
          <span>“{id}” is not a source in this workspace.</span>
          <button type="button" aria-label={`Remove ${id}`} onClick={() => toggle(id)} className="rounded-md p-1 hover:bg-muted">
            <X size={14} />
          </button>
        </p>
      ))}

      {draft.knowledge.length > 0 && (
        <Field label="Passages per run" htmlFor="retrieval-top-k" hint="How many of the most relevant passages are given to the model.">
          <Slider
            id="retrieval-top-k"
            value={draft.settings.retrievalTopK ?? 5}
            min={1}
            max={20}
            step={1}
            onChange={(retrievalTopK) => update((current) => ({ settings: { ...current.settings, retrievalTopK } }))}
            format={String}
          />
        </Field>
      )}

      {docs.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border py-12 text-center text-sm text-muted-foreground">
          No knowledge sources yet.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {docs.map((doc) => {
            const selected = draft.knowledge.includes(doc.id);
            return (
              <button
                key={doc.id}
                type="button"
                role="checkbox"
                aria-checked={selected}
                onClick={() => toggle(doc.id)}
                className={cn(
                  "flex items-center gap-3 rounded-2xl border p-4 text-left transition-all",
                  selected
                    ? "border-primary bg-primary-soft/50 ring-4 ring-primary/10"
                    : "border-border hover:border-primary/40 hover:bg-muted/40",
                )}
              >
                <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                  <FileText className="size-4.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">{doc.name}</span>
                  <span className="block truncate text-xs capitalize text-muted-foreground">
                    {doc.type} · {doc.status}
                  </span>
                </span>
                <span
                  className={cn(
                    "flex size-5 shrink-0 items-center justify-center rounded-md border",
                    selected ? "border-primary bg-primary text-primary-foreground" : "border-input",
                  )}
                >
                  {selected && <Check size={13} strokeWidth={3} />}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
