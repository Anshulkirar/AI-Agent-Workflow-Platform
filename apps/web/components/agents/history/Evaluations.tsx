"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Pencil, Play, Plus, Trash2, X } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Dialog } from "@/components/ui/Dialog";
import { Field, Select, inputClass, textareaClass } from "@/components/ui/Field";
import { Switch } from "@/components/ui/Switch";
import { historyApi, type AgentVersion, type Check, type Dataset, type Evaluation, type EvaluationDetail, type TestCase } from "@/lib/agents/history";
import { reportError } from "@/lib/agents/store";
import { cn } from "@/lib/cn";
import { formatDateTime, formatDuration } from "@/lib/runs/format";

const card = "rounded-2xl border border-border bg-card p-4";
const checks: Record<Check, string> = { contains: "Contains", not_contains: "Does not contain", equals: "Equals", none: "No check" };
const emptyCase = (): TestCase => ({ name: "", input: "", check: "contains", expected: "" });
const tone = { pending: "text-muted-foreground", passed: "text-success", failed: "text-danger", error: "text-danger", completed: "text-foreground" };

type Editing = { id?: string; name: string; cases: TestCase[] };

export function Evaluations({ agentId, versions, canWrite, canRun }: { agentId: string; versions: AgentVersion[]; canWrite: boolean; canRun: boolean }) {
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [evaluations, setEvaluations] = useState<Evaluation[]>([]);
  const [datasetId, setDatasetId] = useState("");
  const [version, setVersion] = useState<number | null>(null);
  const [allowTools, setAllowTools] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<Dataset | null>(null);
  const [compared, setCompared] = useState<string[]>([]);
  const [details, setDetails] = useState<Record<string, EvaluationDetail>>({});

  const load = useCallback(async () => {
    const [sets, runs] = await Promise.all([historyApi.datasets(agentId), historyApi.evaluations(agentId)]);
    setDatasets(sets);
    setEvaluations(runs);
  }, [agentId]);
  useEffect(() => {
    load().catch((error) => reportError("Could not load evaluations", error));
  }, [load]);

  const loadDetails = useCallback(async () => {
    const found = await Promise.all(compared.map((id) => historyApi.evaluation(agentId, id)));
    setDetails(Object.fromEntries(found.map((item) => [item.id, item])));
  }, [agentId, compared]);
  useEffect(() => {
    loadDetails().catch((error) => reportError("Could not load results", error));
  }, [loadDetails]);

  const pending = evaluations.some((item) => item.pending) || Object.values(details).some((item) => item.pending);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => void Promise.all([load(), loadDetails()]).catch(() => {}), 3000);
    return () => window.clearInterval(timer);
  }, [pending, load, loadDetails]);

  const dataset = datasets.find((item) => item.id === datasetId) ?? datasets[0];
  const chosenVersion = version ?? versions[0]?.current_version;

  const evaluate = async () => {
    if (!dataset || !chosenVersion) return;
    setBusy(true);
    try {
      const started = await historyApi.evaluate(agentId, { datasetId: dataset.id, version: chosenVersion, allowTools });
      setCompared((ids) => [...ids, started.id].slice(-3));
      await load();
    } catch (error) {
      reportError("Could not start the evaluation", error);
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!editing) return;
    setBusy(true);
    try {
      await historyApi.saveDataset(agentId, { name: editing.name, cases: editing.cases }, editing.id);
      setEditing(null);
      await load();
    } catch (error) {
      reportError("Could not save the dataset", error);
    } finally {
      setBusy(false);
    }
  };

  const setCase = (index: number, patch: Partial<TestCase>) =>
    setEditing((current) => current && { ...current, cases: current.cases.map((item, at) => (at === index ? { ...item, ...patch } : item)) });
  const columns = compared.map((id) => details[id]).filter((item): item is EvaluationDetail => Boolean(item));
  // Cases are matched by id, so results line up even after a case was edited.
  const caseRows = [...new Map(columns.flatMap((item) => item.results.map((result) => [result.caseId, result.case.name] as const)))];

  return (
    <div className="space-y-4">
      <section className={card}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Datasets</h3>
          {canWrite && (
            <button type="button" className={buttonVariants({ variant: "secondary", size: "sm" })} onClick={() => setEditing({ name: "", cases: [emptyCase()] })}>
              <Plus size={14} /> New dataset
            </button>
          )}
        </div>
        {!datasets.length && <p className="mt-2 text-sm text-muted-foreground">A dataset is a list of inputs and what a good answer should contain.</p>}
        <ul className="mt-2 space-y-1">
          {datasets.map((item) => (
            <li key={item.id} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{item.name} <span className="text-muted-foreground">· {item.cases.length} case{item.cases.length === 1 ? "" : "s"}</span></span>
              {canWrite && (
                <>
                  <button type="button" aria-label={`Edit ${item.name}`} onClick={() => setEditing({ id: item.id, name: item.name, cases: item.cases })} className="rounded-lg p-1.5 hover:bg-muted"><Pencil size={14} /></button>
                  <button type="button" aria-label={`Delete ${item.name}`} onClick={() => setDeleting(item)} className="rounded-lg p-1.5 text-danger hover:bg-danger-soft"><Trash2 size={14} /></button>
                </>
              )}
            </li>
          ))}
        </ul>
        {canRun && dataset && (
          <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-border pt-3">
            <Select aria-label="Dataset" value={dataset.id} onChange={(event) => setDatasetId(event.target.value)}>
              {datasets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
            <Select aria-label="Agent version" value={chosenVersion} onChange={(event) => setVersion(Number(event.target.value))}>
              {versions.map((item) => <option key={item.version} value={item.version}>Version {item.version}</option>)}
            </Select>
            {canWrite && (
              <span className="flex items-center gap-2 text-sm">
                <Switch checked={allowTools} onCheckedChange={setAllowTools} label="Allow tools" /> Allow tools
              </span>
            )}
            <button type="button" disabled={busy} onClick={() => void evaluate()} className={buttonVariants({ size: "sm" })}>
              <Play size={14} /> Run evaluation
            </button>
            <p className="w-full text-xs text-muted-foreground">
              Each case is one agent run and uses credits.{allowTools && " With tools on, they act for real, once per case."}
            </p>
          </div>
        )}
      </section>

      {evaluations.length > 0 && (
        <div className={cn(card, "overflow-x-auto")}>
          <h3 className="text-sm font-semibold">Results <span className="font-normal text-muted-foreground">· select up to three to compare</span></h3>
          <table className="mt-2 w-full whitespace-nowrap text-left text-xs">
            <thead className="text-muted-foreground">
              <tr>{["", "Version", "Dataset", "Pass rate", "Passed / failed / errors", "Avg time", "Tokens", "Started"].map((label) => <th key={label} className="py-1 pr-3">{label}</th>)}</tr>
            </thead>
            <tbody>
              {evaluations.map((item) => (
                <tr key={item.id} className="border-t border-border">
                  <td className="py-1.5 pr-3">
                    <input
                      type="checkbox"
                      aria-label={`Compare version ${item.version} from ${formatDateTime(item.createdAt)}`}
                      checked={compared.includes(item.id)}
                      onChange={(event) => setCompared((ids) => (event.target.checked ? [...ids, item.id].slice(-3) : ids.filter((id) => id !== item.id)))}
                    />
                  </td>
                  <td className="py-1.5 pr-3 font-semibold">v{item.version}{item.allowTools ? " · tools" : ""}</td>
                  <td className="py-1.5 pr-3">{item.datasetName}</td>
                  <td className="py-1.5 pr-3">{item.pending ? `Running (${item.total - item.pending}/${item.total})` : item.passRate === null ? "—" : `${item.passRate}%`}</td>
                  <td className="py-1.5 pr-3">{item.passed} / {item.failed} / {item.errors}</td>
                  <td className="py-1.5 pr-3">{item.avgDurationMs === null ? "—" : formatDuration(item.avgDurationMs)}</td>
                  <td className="py-1.5 pr-3">{(item.promptTokens + item.completionTokens).toLocaleString("en-US")}</td>
                  <td className="py-1.5">{formatDateTime(item.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {columns.length > 0 && (
        <div className={cn(card, "overflow-x-auto")}>
          <table className="w-full table-fixed text-left text-xs" style={{ minWidth: `${10 + columns.length * 16}rem` }}>
            <thead>
              <tr>
                <th className="w-40 py-1 pr-3 text-muted-foreground">Case</th>
                {columns.map((item) => <th key={item.id} className="py-1 pr-3">Version {item.version} · {item.datasetName}</th>)}
              </tr>
            </thead>
            <tbody>
              {caseRows.map(([caseId, name]) => (
                <tr key={caseId} className="border-t border-border align-top">
                  <th scope="row" className="py-2 pr-3 font-medium">{name}</th>
                  {columns.map((item) => {
                    const result = item.results.find((entry) => entry.caseId === caseId);
                    if (!result) return <td key={item.id} className="py-2 pr-3 text-muted-foreground">Not in this run</td>;
                    return (
                      <td key={item.id} className="py-2 pr-3">
                        <p className={cn("font-semibold capitalize", tone[result.status])}>
                          {result.status}{result.durationMs !== null && ` · ${formatDuration(result.durationMs)}`}
                        </p>
                        <p className="text-muted-foreground">{checks[result.case.check]} {result.case.check !== "none" && `“${result.case.expected}”`}</p>
                        <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words">{result.output ?? result.error}</p>
                        {result.runId && <Link href={`/runs/${result.runId}`} className="text-primary hover:underline">View run</Link>}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Dialog
        open={Boolean(editing)}
        onOpenChange={(open) => !open && setEditing(null)}
        title={editing?.id ? "Edit dataset" : "New dataset"}
        variant="sheet"
        footer={<button type="button" disabled={busy} onClick={() => void save()} className={buttonVariants()}>Save dataset</button>}
      >
        {editing && (
          <div className="space-y-4">
            <Field label="Name" htmlFor="dataset-name">
              <input id="dataset-name" value={editing.name} onChange={(event) => setEditing({ ...editing, name: event.target.value })} className={inputClass} />
            </Field>
            {editing.cases.map((item, index) => (
              <fieldset key={item.id ?? index} className="space-y-2 rounded-xl border border-border p-3">
                <div className="flex gap-2">
                  <input aria-label="Case name" placeholder="Case name" value={item.name} onChange={(event) => setCase(index, { name: event.target.value })} className={inputClass} />
                  <button type="button" aria-label="Remove case" disabled={editing.cases.length === 1} onClick={() => setEditing({ ...editing, cases: editing.cases.filter((_, at) => at !== index) })} className="rounded-lg p-2 hover:bg-muted disabled:opacity-40"><X size={15} /></button>
                </div>
                <textarea aria-label="Input" placeholder="Input sent to the agent" rows={3} value={item.input} onChange={(event) => setCase(index, { input: event.target.value })} className={textareaClass} />
                <div className="flex gap-2">
                  <Select aria-label="Check" value={item.check} onChange={(event) => setCase(index, { check: event.target.value as Check })}>
                    {Object.entries(checks).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </Select>
                  {item.check !== "none" && <input aria-label="Expected" placeholder="Expected text" value={item.expected} onChange={(event) => setCase(index, { expected: event.target.value })} className={inputClass} />}
                </div>
              </fieldset>
            ))}
            {editing.cases.length < 50 && (
              <button type="button" className={buttonVariants({ variant: "secondary", size: "sm" })} onClick={() => setEditing({ ...editing, cases: [...editing.cases, emptyCase()] })}>
                <Plus size={14} /> Add case
              </button>
            )}
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete “${deleting?.name}”?`}
        description="Results of earlier evaluations are kept."
        confirmLabel="Delete"
        onConfirm={() => {
          if (!deleting) return;
          void historyApi.removeDataset(agentId, deleting.id).then(load, (error) => reportError("Could not delete the dataset", error));
        }}
      />
    </div>
  );
}
