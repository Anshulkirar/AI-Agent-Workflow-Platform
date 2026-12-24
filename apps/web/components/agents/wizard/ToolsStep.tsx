"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowUpRight, Check, Search, Wrench, X } from "lucide-react";
import { useConnectedTools } from "@/lib/agents/store";
import { cn } from "@/lib/cn";
import type { StepProps } from "./wizard-config";

const kinds: Record<string, string> = { http: "HTTP", web_search: "Web search", postgres: "PostgreSQL", custom: "Custom HTTP" };

export function ToolsStep({ draft, update }: StepProps) {
  const [query, setQuery] = useState("");
  const { items: tools, status, error } = useConnectedTools();

  const visible = tools.filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(query.trim().toLowerCase()));
  // Saved on the agent but not a tool of this workspace (deleted, or an old built-in name).
  const missing = status === "ready" ? draft.tools.filter((id) => !tools.some((tool) => tool.id === id)) : [];

  const toggle = (id: string) =>
    update((current) => ({
      tools: current.tools.includes(id) ? current.tools.filter((tool) => tool !== id) : [...current.tools, id],
    }));

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <label className="flex h-10 flex-1 items-center gap-2 rounded-xl border border-input bg-card px-3 focus-within:border-primary focus-within:ring-4 focus-within:ring-primary/15">
          <Search size={15} className="text-subtle-foreground" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search tools…"
            aria-label="Search tools"
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-subtle-foreground"
          />
        </label>
        <p className="text-sm text-muted-foreground" aria-live="polite">
          <span className="font-semibold text-foreground">{draft.tools.length}</span> selected
        </p>
      </div>

      <p className="text-xs text-muted-foreground">
        Tools connected in this workspace.{" "}
        <Link href="/tools" target="_blank" className="inline-flex items-center gap-0.5 font-semibold text-primary hover:underline">
          Manage tools
          <ArrowUpRight size={12} />
        </Link>
      </p>

      {missing.map((id) => (
        <p key={id} className="flex items-center justify-between gap-3 rounded-xl border border-border px-3 py-2 text-xs text-muted-foreground">
          <span>“{id}” is not a tool in this workspace, so the agent cannot use it.</span>
          <button type="button" aria-label={`Remove ${id}`} onClick={() => toggle(id)} className="rounded-md p-1 hover:bg-muted">
            <X size={14} />
          </button>
        </p>
      ))}

      {status === "loading" ? (
        <div aria-busy="true" aria-label="Loading tools" className="h-32 animate-pulse rounded-2xl bg-muted" />
      ) : status === "error" ? (
        <p role="alert" className="text-sm text-danger">Could not load tools: {error}</p>
      ) : visible.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border py-12 text-center text-sm text-muted-foreground">
          {tools.length ? "No tools match your search." : "No tools are connected in this workspace yet."}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {visible.map((tool) => {
            const selected = draft.tools.includes(tool.id);
            return (
              <button
                key={tool.id}
                type="button"
                aria-pressed={selected}
                onClick={() => toggle(tool.id)}
                className={cn(
                  "flex items-start gap-3 rounded-2xl border p-4 text-left transition-all",
                  selected
                    ? "border-primary bg-primary-soft/50 ring-4 ring-primary/10"
                    : "border-border hover:border-primary/40 hover:bg-muted/40",
                )}
              >
                <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                  <Wrench className="size-4.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 text-sm font-semibold">
                    <span className="truncate">{tool.name}</span>
                    <span className="rounded bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground">
                      {kinds[tool.definitionKey] ?? tool.definitionKey}
                    </span>
                    {!tool.enabled && <span className="rounded bg-muted px-1.5 py-px text-[10px] font-semibold text-muted-foreground">Disabled</span>}
                    {!tool.executable && <span className="rounded bg-muted px-1.5 py-px text-[10px] font-semibold text-muted-foreground">Can&apos;t run yet</span>}
                  </span>
                  <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">{tool.description}</span>
                </span>
                <span
                  className={cn(
                    "flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors",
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
