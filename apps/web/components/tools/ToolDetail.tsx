"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, CircleAlert, CircleCheck, Info, PackageSearch, Trash2, Zap } from "lucide-react";
import { AgentPageSkeleton } from "@/components/agents/AgentNotFound";
import { Card, CardHeader } from "@/components/dashboard/Card";
import { buttonVariants } from "@/components/ui/button";
import { Breadcrumbs } from "@/components/ui/Breadcrumbs";
import { EmptyState } from "@/components/ui/PageKit";
import { RelativeTime } from "@/components/ui/RelativeTime";
import { Switch } from "@/components/ui/Switch";
import { usePermissions } from "@/lib/organizations/permissions";
import { toast } from "@/lib/toast";
import { toolVisual } from "@/lib/tools/catalog";
import { reloadDefinitions, reloadTools, toolStore, useDefinitionList, useToolList } from "@/lib/tools/store";
import type { Tool, ToolDefinition } from "@/lib/tools/types";
import { ToolForm } from "./ToolForm";
import { ToolIcon, ToolStatusBadge } from "./ToolVisuals";
import { useToolActions } from "./use-tool-actions";

/** `/tools/:id` is either a connected tool (its uuid) or a catalogue entry to connect (its slug). */
export function ToolDetailPage({ id }: { id: string }) {
  const connected = useToolList();
  const catalogue = useDefinitionList();
  const tool = connected.items.find((item) => item.id === id);
  const definition = catalogue.items.find((item) => (tool ? item.key === tool.definitionKey : item.id === id));

  if (tool && definition) return <ConnectedToolView key={tool.id} tool={tool} definition={definition} />;
  if (definition) return <ConnectView key={definition.id} definition={definition} />;
  if (connected.status === "loading" || catalogue.status === "loading") return <AgentPageSkeleton />;

  const error = connected.error ?? catalogue.error;
  return (
    <EmptyState
      icon={PackageSearch}
      title={error ? "Could not load the tool" : "Tool not found"}
      description={error ?? "It may have been disconnected, or belong to another workspace."}
      action={
        <>
          {error && (
            <button
              type="button"
              onClick={() => {
                void reloadTools();
                void reloadDefinitions();
              }}
              className={buttonVariants({ size: "sm" })}
            >
              Try again
            </button>
          )}
          <Link href="/tools" className={buttonVariants({ variant: "secondary", size: "sm" })}>
            <ArrowLeft size={14} />
            Back to tools
          </Link>
        </>
      }
    />
  );
}

export function NewCustomToolPage() {
  return <ToolDetailPage id="custom-tool" />;
}

function Header({ definition, title, children }: { definition: ToolDefinition; title: string; children?: React.ReactNode }) {
  return (
    <header className="space-y-4 animate-fade-up">
      <Breadcrumbs items={[{ label: "Tools", href: "/tools" }, { label: title }]} />
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
        <div className="flex min-w-0 items-start gap-4">
          <ToolIcon tool={toolVisual(definition.key)} size="lg" />
          <div className="min-w-0">
            <h1 className="text-2xl font-bold tracking-tight">{title}</h1>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{definition.description}</p>
          </div>
        </div>
        {children}
      </div>
    </header>
  );
}

function Notice({ tone, children }: { tone: "info" | "error" | "success"; children: React.ReactNode }) {
  const Icon = tone === "error" ? CircleAlert : tone === "success" ? CircleCheck : Info;
  const style = tone === "error" ? "border-danger/30 bg-danger-soft" : tone === "success" ? "border-success/30 bg-success-soft" : "border-amber-500/30 bg-amber-500/10";
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`flex items-start gap-3 rounded-2xl border p-4 text-sm ${style}`}>
      <Icon size={18} className="mt-0.5 shrink-0" />
      <p className="min-w-0 break-words">{children}</p>
    </div>
  );
}

const notRunnable = "AgentFlow can't run this tool yet. You can save its settings, but agents won't be offered it.";

function ConnectView({ definition }: { definition: ToolDefinition }) {
  const router = useRouter();
  const canManage = usePermissions().can("tools:manage");

  return (
    <div className="space-y-6">
      <Header definition={definition} title={definition.name} />
      {!definition.executable && <Notice tone="info">{notRunnable}</Notice>}
      <Card>
        <CardHeader title="Connect" subtitle="Credentials are sent once, stored encrypted, and never shown again." />
        {canManage ? (
          <ToolForm
            definition={definition}
            submitLabel={definition.executable ? "Connect & test" : "Save tool"}
            onSubmit={async (settings) => {
              const tool = await toolStore.create({ definitionKey: definition.key, ...settings });
              toast({ title: `${tool.name} saved` });
              // The result of the test is shown on the tool's page, so a failure here needs no handling.
              if (tool.executable) await toolStore.test(tool.id).catch(() => {});
              router.push(`/tools/${tool.id}`);
            }}
          />
        ) : (
          <p className="text-sm text-muted-foreground">Only owners and admins can connect tools.</p>
        )}
      </Card>
    </div>
  );
}

function ConnectedToolView({ tool, definition }: { tool: Tool; definition: ToolDefinition }) {
  const router = useRouter();
  const canManage = usePermissions().can("tools:manage");
  const { test, testing, setEnabled, requestRemove, dialog } = useToolActions(() => router.push("/tools"));

  return (
    <div className="space-y-6">
      <Header definition={definition} title={tool.name}>
        <div className="flex shrink-0 items-center gap-3">
          <ToolStatusBadge tool={tool} />
          {canManage && (
            <>
              <Switch checked={tool.enabled} onCheckedChange={(enabled) => setEnabled(tool, enabled)} label={`${tool.name} enabled`} />
              <button type="button" onClick={() => requestRemove(tool)} className={buttonVariants({ variant: "secondary", size: "sm" })}>
                <Trash2 size={14} />
                Disconnect
              </button>
            </>
          )}
        </div>
      </Header>

      {!tool.executable ? (
        <Notice tone="info">{notRunnable}</Notice>
      ) : tool.status === "error" ? (
        <Notice tone="error">Connection failed: {tool.lastError}</Notice>
      ) : tool.status === "connected" ? (
        <Notice tone="success">
          Connected{tool.lastTestedAt && <> — tested <RelativeTime iso={tool.lastTestedAt} /></>}.
        </Notice>
      ) : (
        <Notice tone="info">Not tested yet. Run a connection test.</Notice>
      )}

      {canManage ? (
        <Card>
          <CardHeader
            title="Connection"
            subtitle={tool.credentialsConfigured ? "Credentials are saved and encrypted." : "No credentials saved."}
            action={
              tool.executable && (
                <button type="button" onClick={() => void test(tool)} disabled={testing === tool.id} className={buttonVariants({ variant: "secondary", size: "sm" })}>
                  <Zap size={14} />
                  {testing === tool.id ? "Testing…" : "Test connection"}
                </button>
              )
            }
          />
          <ToolForm
            definition={definition}
            tool={tool}
            submitLabel="Save changes"
            onSubmit={async (settings) => {
              await toolStore.update(tool.id, settings);
              toast({ title: "Tool saved" });
            }}
          />
        </Card>
      ) : (
        <p className="text-sm text-muted-foreground">Only owners and admins can see or change this tool&apos;s configuration.</p>
      )}
      {dialog}
    </div>
  );
}
