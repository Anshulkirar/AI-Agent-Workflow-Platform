import { useEffect } from "react";
import { createRemoteList } from "@/lib/agents/remote-list";
import { knowledgeApi, type Metadata } from "./api";
import type { KnowledgeDoc } from "./types";

const POLL_MS = 2000;

// Earlier versions kept simulated sources in the browser.
if (typeof window !== "undefined") {
  try {
    Object.keys(window.localStorage)
      .filter((key) => key.startsWith("agentflow-knowledge-v1"))
      .forEach((key) => window.localStorage.removeItem(key));
  } catch {}
}

const docs = createRemoteList(knowledgeApi.list);

export const isProcessing = (doc: KnowledgeDoc) => doc.status === "queued" || doc.status === "processing";

/** The list with its loading and error state, re-fetched while anything is still being processed. */
export function useKnowledgeList() {
  const list = docs.useList();
  const busy = list.items.some(isProcessing);
  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void docs.load();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [busy]);
  return list;
}

export const reloadKnowledge = docs.load;

export function useKnowledgeDocs() {
  return useKnowledgeList().items;
}

/** Adds a source the server just accepted, unless the workspace changed while it was in flight. */
function added(doc: KnowledgeDoc, workspace: string | undefined) {
  if (workspace === docs.workspace()) docs.change((items) => [doc, ...items.filter((item) => item.id !== doc.id)]);
  return doc;
}

export const knowledgeStore = {
  async upload(file: File, metadata: Metadata, onProgress: (percent: number) => void) {
    const workspace = docs.workspace();
    return added(await knowledgeApi.upload(file, metadata, onProgress), workspace);
  },
  async create(source: Record<string, unknown>) {
    const workspace = docs.workspace();
    return added(await knowledgeApi.create(source), workspace);
  },
  /** Processes a source again (retry after a failure, or re-fetch a website). */
  async retry(id: string) {
    const doc = await knowledgeApi.retry(id);
    docs.change((items) => items.map((item) => (item.id === id ? doc : item)));
  },
  async remove(id: string) {
    await knowledgeApi.remove(id);
    docs.change((items) => items.filter((item) => item.id !== id));
  },
};
