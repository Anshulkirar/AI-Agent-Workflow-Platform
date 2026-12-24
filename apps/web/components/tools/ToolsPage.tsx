"use client";

import Link from "next/link";
import { useState } from "react";
import { PackageSearch, Plus, RotateCw, Trash2, Zap } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { EmptyState, FilterTabs, SearchInput } from "@/components/ui/PageKit";
import { Switch } from "@/components/ui/Switch";
import { usePermissions } from "@/lib/organizations/permissions";
import { cn } from "@/lib/cn";
import { categoriesOf, toolVisual } from "@/lib/tools/catalog";
import { reloadDefinitions, reloadTools, useDefinitionList, useToolList } from "@/lib/tools/store";
import { ToolIcon, ToolStatusBadge } from "./ToolVisuals";
import { useToolActions } from "./use-tool-actions";

type View = "installed" | "marketplace";

export function ToolsPage({ initialView = "installed" }: { initialView?: View }) {
  const connected = useToolList();
  const catalogue = useDefinitionList();
  const canManage = usePermissions().can("tools:manage");
  const { test, testing, setEnabled, requestRemove, dialog } = useToolActions();
  const [view, setView] = useState<View>(initialView);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("All");

  const term = query.trim().toLowerCase();
  const categoryOf = new Map(catalogue.items.map((item) => [item.key, item.category]));
  const matches = (name: string, description: string, itemCategory: string | undefined) =>
    (category === "All" || itemCategory === category) && `${name} ${description}`.toLowerCase().includes(term);
  const tools = connected.items.filter((tool) => matches(tool.name, tool.description, categoryOf.get(tool.definitionKey)));
  const available = catalogue.items.filter((item) => matches(item.name, item.description, item.category));
  const current = view === "installed" ? connected : catalogue;

  return (
    <div className="space-y-6">
      <header className="flex flex-col justify-between gap-4 animate-fade-up sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-bold tracking-tight sm:text-[28px]">Tools</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">Connect the APIs and services your agents can act with.</p>
        </div>
        {canManage && (
          <Link href="/tools/new" className={buttonVariants({ className: "self-start sm:self-auto" })}>
            <Plus size={16} />
            Custom tool
          </Link>
        )}
      </header>

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <FilterTabs
          label="Tool views"
          value={view}
          onChange={setView}
          options={[
            { value: "installed", label: "Connected", count: connected.items.length },
            { value: "marketplace", label: "Available", count: catalogue.items.length },
          ]}
        />
        <SearchInput value={query} onChange={setQuery} placeholder="Search tools…" label="Search tools" className="lg:w-80" />
      </div>

      <div className="flex gap-1.5 overflow-x-auto pb-1" role="group" aria-label="Filter by category">
        {categoriesOf(catalogue.items).map((item) => (
          <button
            key={item}
            type="button"
            aria-pressed={category === item}
            onClick={() => setCategory(item)}
            className={cn(
              "shrink-0 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors",
              category === item ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-muted-foreground hover:text-foreground",
            )}
          >
            {item}
          </button>
        ))}
      </div>

      {current.status === "loading" ? (
        <div aria-busy="true" aria-label="Loading tools" className="h-48 animate-pulse rounded-2xl bg-muted" />
      ) : current.status === "error" ? (
        <EmptyState
          icon={RotateCw}
          title="Could not load tools"
          description={current.error ?? ""}
          action={
            <button type="button" onClick={() => void (view === "installed" ? reloadTools() : reloadDefinitions())} className={buttonVariants({ size: "sm" })}>
              Try again
            </button>
          }
        />
      ) : view === "installed" ? (
        tools.length === 0 ? (
          <EmptyState
            icon={PackageSearch}
            title={connected.items.length ? "No tools match" : "No tools connected yet"}
            description={connected.items.length ? "Try another search or category." : "Pick one from the available tools."}
            action={
              <button type="button" onClick={() => setView("marketplace")} className={buttonVariants({ size: "sm" })}>
                See available tools
              </button>
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-3">
            {tools.map((tool) => (
              <article key={tool.id} className="flex flex-col rounded-2xl border border-border bg-card p-5">
                <div className="flex items-start gap-3">
                  <ToolIcon tool={toolVisual(tool.definitionKey)} />
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate font-semibold">
                      <Link href={`/tools/${tool.id}`} className="hover:underline">
                        {tool.name}
                      </Link>
                    </h3>
                    <p className="text-xs text-muted-foreground">{categoryOf.get(tool.definitionKey)}</p>
                  </div>
                  <ToolStatusBadge tool={tool} />
                </div>
                <p className="mb-4 mt-3 line-clamp-2 text-sm text-muted-foreground">{tool.description}</p>
                {tool.enabled && tool.status === "error" && <p className="mb-4 line-clamp-3 rounded-xl bg-danger-soft px-3 py-2 text-xs text-danger">{tool.lastError}</p>}
                {canManage && (
                  <div className="mt-auto flex items-center gap-2 border-t border-border pt-4">
                    <button type="button" onClick={() => void test(tool)} disabled={!tool.executable || testing === tool.id} className={buttonVariants({ variant: "secondary", size: "sm" })}>
                      <Zap size={14} />
                      {testing === tool.id ? "Testing…" : "Test"}
                    </button>
                    <button type="button" onClick={() => requestRemove(tool)} className={buttonVariants({ variant: "ghost", size: "sm" })}>
                      <Trash2 size={14} />
                      Disconnect
                    </button>
                    <Switch size="sm" checked={tool.enabled} onCheckedChange={(enabled) => setEnabled(tool, enabled)} label={`${tool.name} enabled`} className="ml-auto" />
                  </div>
                )}
              </article>
            ))}
          </div>
        )
      ) : available.length === 0 ? (
        <EmptyState icon={PackageSearch} title="Nothing matches" description="Try another search or category." />
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-3">
          {available.map((item) => {
            const count = connected.items.filter((tool) => tool.definitionKey === item.key).length;
            return (
              <Link key={item.id} href={`/tools/${item.id}`} className="flex flex-col rounded-2xl border border-border bg-card p-5 transition-colors hover:border-primary/40">
                <div className="flex items-start gap-3">
                  <ToolIcon tool={toolVisual(item.key)} />
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate font-semibold">{item.name}</h3>
                    <p className="text-xs text-muted-foreground">{item.category}</p>
                  </div>
                  {count > 0 && <span className="rounded-md bg-success-soft px-2 py-0.5 text-[11px] font-semibold text-success">{count} connected</span>}
                </div>
                <p className="mt-3 line-clamp-2 text-sm text-muted-foreground">{item.description}</p>
                {!item.executable && <p className="mt-3 text-xs text-subtle-foreground">Can be saved; agents can&apos;t run it yet.</p>}
              </Link>
            );
          })}
        </div>
      )}

      {dialog}
    </div>
  );
}
