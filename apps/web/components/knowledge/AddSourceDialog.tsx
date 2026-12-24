"use client";

import { useRef, useState, type DragEvent } from "react";
import { CircleAlert, CloudUpload, FileText, Globe, Type, X } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { Dialog } from "@/components/ui/Dialog";
import { Field, Select, inputClass, textareaClass } from "@/components/ui/Field";
import { knowledgeSources } from "@/lib/agents/catalog";
import { cn } from "@/lib/cn";
import {
  ACCEPT_ATTRIBUTE,
  MAX_FILES_PER_UPLOAD,
  MAX_FILE_BYTES,
  detectFileKind,
  fileKinds,
  formatBytes,
  validateFile,
} from "@/lib/knowledge/files";
import { knowledgeStore } from "@/lib/knowledge/store";
import type { KnowledgeDoc } from "@/lib/knowledge/types";
import { toast } from "@/lib/toast";

type Tab = "upload" | "url" | "text";
type Pending = { id: string; file: File; error: string | null };

export function AddSourceDialog({
  open,
  onOpenChange,
  docs,
  defaultCollection,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  docs: KnowledgeDoc[];
  defaultCollection: string;
}) {
  const [tab, setTab] = useState<Tab>("upload");
  const [collectionId, setCollectionId] = useState(defaultCollection);
  const [pending, setPending] = useState<Pending[]>([]);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [progress, setProgress] = useState<Record<string, number>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Website
  const [url, setUrl] = useState("");
  // Text
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");

  const collection = knowledgeSources.find((item) => item.id === collectionId) ?? knowledgeSources[0]!;
  const takenNames = new Set(docs.filter((doc) => doc.collectionId === collectionId).map((doc) => doc.name.toLowerCase()));

  const reset = () => {
    setPending([]);
    setUrl("");
    setTitle("");
    setContent("");
    setSubmitted(false);
    setSubmitting(false);
    setProgress({});
    setFailure(null);
  };

  const close = () => {
    // Closing mid-upload would hide whether the files arrived.
    if (submitting) return;
    onOpenChange(false);
    window.setTimeout(reset, 200);
  };

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    setPending((current) => {
      const names = new Set([...takenNames, ...current.map((item) => item.file.name.toLowerCase())]);
      const room = Math.max(0, MAX_FILES_PER_UPLOAD - current.length);
      const next = [...list].slice(0, room).map((file) => {
        const error = validateFile(file, names);
        names.add(file.name.toLowerCase());
        return { id: `${file.name}-${file.size}-${Math.random().toString(36).slice(2, 6)}`, file, error };
      });
      if (list.length > room) toast({ tone: "info", title: `Only ${MAX_FILES_PER_UPLOAD} files per upload`, description: "Add the rest in another batch." });
      return [...current, ...next];
    });
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    addFiles(event.dataTransfer.files);
  };

  // --- validation
  const validFiles = pending.filter((item) => !item.error);
  const urlError = (() => {
    const value = url.trim();
    if (!value) return "Enter a website URL.";
    try {
      const parsed = new URL(value);
      if (!/^https?:$/.test(parsed.protocol)) return "Only http:// and https:// URLs are supported.";
    } catch {
      return "Enter a valid URL, like https://docs.example.com.";
    }
    if (docs.some((doc) => doc.url === value)) return "This URL is already a source.";
    return null;
  })();
  const titleError = title.trim().length < 3 ? "Give the text a title (3+ characters)." : takenNames.has(title.trim().toLowerCase()) ? "A source with this title already exists." : null;
  const contentError = content.trim().length < 20 ? "Add at least 20 characters of content." : content.length > 20_000 ? "Keep text sources under 20,000 characters." : null;

  const submit = async () => {
    setSubmitted(true);
    setFailure(null);
    if (tab === "upload" ? !validFiles.length : tab === "url" ? urlError : titleError || contentError) return;
    setSubmitting(true);
    let done = false;
    try {
      if (tab === "upload") {
        const failures = new Map<string, string>();
        let sent = 0;
        // One at a time, so each file has its own progress and its own error.
        for (const item of validFiles) {
          try {
            await knowledgeStore.upload(item.file, { collectionId }, (percent) => setProgress((current) => ({ ...current, [item.id]: percent })));
            sent++;
            setPending((current) => current.filter((entry) => entry.id !== item.id));
          } catch (error) {
            failures.set(item.id, error instanceof Error ? error.message : "Upload failed.");
          }
        }
        setPending((current) => current.map((entry) => ({ ...entry, error: failures.get(entry.id) ?? entry.error })));
        if (sent) toast({ title: `${sent} file${sent === 1 ? "" : "s"} uploaded`, description: `Processing into “${collection.name}”.` });
        done = failures.size === 0;
      } else {
        const source =
          tab === "url"
            ? { type: "url", name: new URL(url.trim()).hostname.replace(/^www\./, ""), url: url.trim() }
            : { type: "text", name: title.trim(), text: content.trim() };
        await knowledgeStore.create({ ...source, collectionId, tags: [] });
        toast({ title: "Source added", description: `Processing into “${collection.name}”.` });
        done = true;
      }
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Couldn't add the source.");
    }
    setSubmitting(false);
    if (done) {
      onOpenChange(false);
      window.setTimeout(reset, 200);
    }
  };

  const tabs: { value: Tab; label: string; icon: typeof FileText }[] = [
    { value: "upload", label: "Upload files", icon: CloudUpload },
    { value: "url", label: "Website", icon: Globe },
    { value: "text", label: "Text", icon: Type },
  ];

  const submitLabel =
    tab === "upload" ? `Upload ${validFiles.length || ""} file${validFiles.length === 1 ? "" : "s"}`.replace("  ", " ") : tab === "url" ? "Add website" : "Add text";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title="Add knowledge source"
      description="Files, websites and text are chunked and indexed so agents can search them."
      footer={
        <>
          <button type="button" onClick={close} disabled={submitting} className={buttonVariants({ variant: "ghost" })}>
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={submitting || (tab === "upload" && validFiles.length === 0)}
            className={buttonVariants({ className: "min-w-32" })}
          >
            {submitting ? "Uploading…" : submitLabel}
          </button>
        </>
      }
    >
      <div className="space-y-5">
        {failure && (
          <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2.5 text-sm text-danger">
            {failure}
          </p>
        )}
        <div role="tablist" aria-label="Source type" className="grid grid-cols-3 gap-1 rounded-xl border border-border bg-muted p-1">
          {tabs.map(({ value, label, icon: Icon }) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              onClick={() => {
                setTab(value);
                setSubmitted(false);
              }}
              className={cn(
                "flex h-9 items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition-all",
                tab === value ? "bg-card text-foreground shadow-sm ring-1 ring-border" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon size={14} />
              {label}
            </button>
          ))}
        </div>

        <Field label="Collection" htmlFor="source-collection" hint={collection.description}>
          <Select id="source-collection" value={collectionId} onChange={(event) => setCollectionId(event.target.value)}>
            {knowledgeSources.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
        </Field>

        {tab === "upload" && (
          <div className="space-y-3">
            <div
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              className={cn(
                "flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-6 py-8 text-center transition-colors",
                dragging ? "border-primary bg-primary-soft/50" : "border-border",
              )}
            >
              <span className="flex size-11 items-center justify-center rounded-2xl bg-primary-soft text-primary-soft-foreground">
                <CloudUpload size={20} />
              </span>
              <p className="text-sm font-semibold">Drag and drop files here</p>
              <p className="text-xs text-muted-foreground">
                {Object.values(fileKinds).map((kind) => kind.label).join(", ")} · up to {formatBytes(MAX_FILE_BYTES)} each
              </p>
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className="mt-1 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-semibold transition hover:border-primary/40"
              >
                Browse files
              </button>
              <input
                ref={inputRef}
                type="file"
                multiple
                accept={ACCEPT_ATTRIBUTE}
                className="sr-only"
                tabIndex={-1}
                onChange={(event) => {
                  addFiles(event.target.files);
                  event.target.value = "";
                }}
              />
            </div>
            {submitted && validFiles.length === 0 && <p className="text-xs font-medium text-danger">Add at least one supported file.</p>}
            {pending.length > 0 && (
              <ul className="space-y-2" aria-label="Selected files">
                {pending.map((item) => (
                  <li
                    key={item.id}
                    className={cn("flex items-center gap-3 rounded-xl border px-3 py-2.5 animate-fade-in", item.error ? "border-danger/40 bg-danger-soft/50" : "border-border")}
                  >
                    <FileText size={16} className={item.error ? "text-danger" : "text-primary"} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{item.file.name}</span>
                      <span className={cn("block text-[11px]", item.error ? "font-medium text-danger" : "text-muted-foreground")}>
                        {item.error ?? `${formatBytes(item.file.size)} · ${fileKinds[detectFileKind(item.file.name)!].label}`}
                      </span>
                      {progress[item.id] !== undefined && !item.error && (
                        <span role="progressbar" aria-valuenow={progress[item.id]} aria-valuemin={0} aria-valuemax={100} aria-label={`Uploading ${item.file.name}`} className="mt-1 block h-1.5 overflow-hidden rounded-full bg-muted">
                          <span className="block h-full rounded-full bg-primary transition-[width]" style={{ width: `${progress[item.id]}%` }} />
                        </span>
                      )}
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove ${item.file.name}`}
                      disabled={submitting}
                      onClick={() => setPending((current) => current.filter((entry) => entry.id !== item.id))}
                      className="rounded-md p-1 text-subtle-foreground hover:bg-muted hover:text-foreground"
                    >
                      <X size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <p className="flex items-start gap-1.5 text-[11px] text-subtle-foreground">
              <CircleAlert size={12} className="mt-px shrink-0" />
              Scanned PDFs without selectable text can&apos;t be read yet.
            </p>
          </div>
        )}

        {tab === "url" && (
          <div className="space-y-4">
            <Field label="Website URL" htmlFor="source-url" error={submitted ? (urlError ?? undefined) : undefined}>
              <input
                id="source-url"
                type="url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://docs.example.com"
                aria-invalid={submitted && urlError ? true : undefined}
                className={inputClass}
              />
            </Field>
            <p className="text-xs text-muted-foreground">Only this page is fetched.</p>
          </div>
        )}

        {tab === "text" && (
          <div className="space-y-4">
            <Field label="Title" htmlFor="source-title" error={submitted ? (titleError ?? undefined) : undefined}>
              <input
                id="source-title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="e.g. Refund policy"
                aria-invalid={submitted && titleError ? true : undefined}
                className={inputClass}
              />
            </Field>
            <Field
              label="Content"
              htmlFor="source-content"
              error={submitted ? (contentError ?? undefined) : undefined}
              aside={<span className="text-[11px] tabular-nums text-subtle-foreground">{content.length.toLocaleString("en-US")}/20,000</span>}
            >
              <textarea
                id="source-content"
                rows={8}
                value={content}
                onChange={(event) => setContent(event.target.value)}
                placeholder="Paste FAQs, policies or notes…"
                aria-invalid={submitted && contentError ? true : undefined}
                className={textareaClass}
              />
            </Field>
          </div>
        )}
      </div>
    </Dialog>
  );
}
