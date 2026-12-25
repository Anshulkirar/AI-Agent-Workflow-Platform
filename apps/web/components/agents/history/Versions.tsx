"use client";

import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Select, inputClass } from "@/components/ui/Field";
import { toolsById } from "@/lib/agents/catalog";
import { configChanges, diffLines, historyApi, type AgentVersion } from "@/lib/agents/history";
import { reloadAgents, reportError, useConnectedTools } from "@/lib/agents/store";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/runs/format";
import { toast } from "@/lib/toast";

const card = "rounded-2xl border border-border bg-card p-4";

export function Versions({ agentId, versions, canWrite, userId, onChanged }: { agentId: string; versions: AgentVersion[]; canWrite: boolean; userId: string; onChanged: () => Promise<void> }) {
  const connected = useConnectedTools().items;
  const current = versions[0]?.current_version ?? 0;
  const [selected, setSelected] = useState<number | null>(null);
  const [against, setAgainst] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const version = versions.find((item) => item.version === (selected ?? current)) ?? versions[0];
  if (!version) return <p className="text-sm text-muted-foreground">No versions yet.</p>;
  const other = versions.find((item) => item.version === against);
  const nameOf = (reference: string) => toolsById.get(reference)?.name ?? connected.find((tool) => tool.id === reference)?.name ?? reference;

  const rollback = async () => {
    setBusy(true);
    try {
      await historyApi.rollback(agentId, version.version, current, reason.trim());
      toast({ title: `Rolled back to version ${version.version}`, description: "Saved as a new version." });
      setSelected(null);
      setReason("");
      await Promise.all([onChanged(), reloadAgents()]);
    } catch (error) {
      reportError("Could not roll back", error);
      await onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
      <ul aria-label="Versions" className="space-y-1.5 lg:max-h-[70vh] lg:overflow-y-auto">
        {versions.map((item) => (
          <li key={item.version}>
            <button
              type="button"
              onClick={() => { setSelected(item.version); setAgainst(null); }}
              aria-current={item.version === version.version}
              className={cn("w-full rounded-xl border px-3 py-2.5 text-left", item.version === version.version ? "border-primary bg-primary-soft/50" : "border-border hover:bg-muted")}
            >
              <span className="flex items-center justify-between text-sm font-semibold">
                Version {item.version}
                {item.version === current && <span className="rounded-md bg-success-soft px-1.5 py-0.5 text-[11px] text-success">Current</span>}
              </span>
              <span className="block truncate text-xs text-muted-foreground">{item.changelog ?? "No description"}</span>
              <span className="block text-[11px] text-subtle-foreground">
                {formatDateTime(item.created_at)} · {item.user_id === userId ? "you" : "a colleague"}
              </span>
            </button>
          </li>
        ))}
      </ul>

      <div className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="compare" className="text-sm font-medium">Compare version {version.version} with</label>
          <Select id="compare" value={against ?? ""} onChange={(event) => setAgainst(event.target.value ? Number(event.target.value) : null)}>
            <option value="">Nothing (inspect)</option>
            {versions.filter((item) => item.version !== version.version).map((item) => (
              <option key={item.version} value={item.version}>Version {item.version}</option>
            ))}
          </Select>
          {canWrite && version.version !== current && (
            <div className="ml-auto flex flex-wrap gap-2">
              <input aria-label="Reason for rollback" placeholder="Reason (optional)" maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} className={cn(inputClass, "w-56")} />
              <button type="button" disabled={busy} onClick={() => setConfirming(true)} className={buttonVariants()}>
                <RotateCcw size={16} /> Roll back to this
              </button>
            </div>
          )}
        </div>

        {other ? <Comparison from={other} to={version} nameOf={nameOf} /> : (
          <>
            <section className={card}>
              <h3 className="text-sm font-semibold">Instructions</h3>
              <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap text-xs leading-5">{version.instructions || "None"}</pre>
            </section>
            <section className={card}>
              <h3 className="text-sm font-semibold">Model settings</h3>
              <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-3">
                {Object.entries(version.settings ?? {}).map(([key, value]) => (
                  <div key={key}><dt className="text-muted-foreground">{key}</dt><dd className="font-medium">{String(value)}</dd></div>
                ))}
              </dl>
            </section>
            <section className={card}>
              <h3 className="text-sm font-semibold">Tools and knowledge</h3>
              <p className="mt-2 text-xs">Tools: {version.tools.map(nameOf).join(", ") || "none"}</p>
              <p className="mt-1 text-xs">Knowledge: {version.knowledge.join(", ") || "none"}</p>
              {version.workflow?.nodes.filter((node) => node.data.kind === "tool").map((node) => (
                <details key={node.id} className="mt-2 text-xs">
                  <summary className="cursor-pointer font-medium">{node.data.label} configuration</summary>
                  <pre className="mt-1 overflow-auto rounded-lg bg-muted p-2">{JSON.stringify(node.data.config, null, 2)}</pre>
                </details>
              ))}
            </section>
          </>
        )}
      </div>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        tone="primary"
        title={`Roll back to version ${version.version}?`}
        description={`Its instructions, settings, tools, knowledge and workflow become a new version after ${current}. Nothing is deleted. Name, description and status stay as they are.`}
        confirmLabel="Roll back"
        onConfirm={() => void rollback()}
      />
    </div>
  );
}

function Comparison({ from, to, nameOf }: { from: AgentVersion; to: AgentVersion; nameOf: (reference: string) => string }) {
  const changes = configChanges(from, to, nameOf);
  const lines = from.instructions === to.instructions ? null : diffLines(from.instructions, to.instructions);
  if (!changes.length && !lines) return <p className={card + " text-sm"}>Versions {from.version} and {to.version} have the same configuration.</p>;
  return (
    <>
      {lines && (
        <section className={card}>
          <h3 className="text-sm font-semibold">Instructions: version {from.version} → {to.version}</h3>
          <pre className="mt-2 max-h-80 overflow-auto text-xs leading-5">
            {lines.map((line, index) => (
              <div key={index} className={cn("whitespace-pre-wrap px-1", line.type === "added" && "bg-success-soft text-success", line.type === "removed" && "bg-danger-soft text-danger")}>
                {line.type === "added" ? "+ " : line.type === "removed" ? "- " : "  "}{line.text}
              </div>
            ))}
          </pre>
        </section>
      )}
      {changes.length > 0 && (
        <div className={cn(card, "overflow-x-auto")}>
          <table className="w-full text-left text-xs">
            <thead className="text-muted-foreground">
              <tr><th className="py-1 pr-3">Changed</th><th className="py-1 pr-3">Version {from.version}</th><th className="py-1">Version {to.version}</th></tr>
            </thead>
            <tbody>
              {changes.map((change) => (
                <tr key={change.label} className="border-t border-border align-top">
                  <th scope="row" className="py-1.5 pr-3 font-medium">{change.label}</th>
                  <td className="break-all py-1.5 pr-3">{change.before}</td>
                  <td className="break-all py-1.5">{change.after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
