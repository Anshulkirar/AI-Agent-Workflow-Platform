export type SourceType = "file" | "url" | "text";
export type FileKind = "pdf" | "docx" | "txt" | "md" | "csv" | "xlsx" | "json" | "html";
export type ProcessingStatus = "queued" | "processing" | "ready" | "failed";
export type ProcessingStage = "uploading" | "crawling" | "parsing" | "chunking" | "embedding" | "indexing";
export type SyncSchedule = "manual" | "daily" | "weekly";

export type KnowledgeDoc = {
  /** Set by the server on items it stores. */
  ownerId?: string;
  id: string;
  name: string;
  type: SourceType;
  fileKind?: FileKind;
  url?: string;
  syncSchedule?: SyncSchedule;
  /** A collection from the shared knowledge catalog (lib/agents/catalog.ts). */
  collectionId: string;
  tags: string[];
  sizeBytes: number;
  pages?: number;
  chunks: number;
  tokens: number;
  status: ProcessingStatus;
  stage?: ProcessingStage;
  /** Overall processing progress, 0–100. */
  progress: number;
  error?: string;
  attempts: number;
  /** Extracted text (or the first part of it). */
  preview: string;
  createdAt: string;
  updatedAt: string;
  processedAt: string | null;
};
