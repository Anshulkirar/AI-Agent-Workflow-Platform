import { tenantHeaders } from "@/lib/organizations/tenant";
import type { KnowledgeDoc } from "./types";

const BASE = "/api/v1/knowledge";
type ErrorBody = { error?: { message?: string } } | null;

const message = (body: ErrorBody, status: number) => body?.error?.message ?? `Request failed (${status}).`;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      credentials: "include",
      cache: "no-store",
      ...init,
      // Only with a body: the server rejects an empty body declared as JSON.
      headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...tenantHeaders() },
    });
  } catch {
    throw new Error("Could not reach the server. Check your connection.");
  }
  if (!response.ok) throw new Error(message((await response.json().catch(() => null)) as ErrorBody, response.status));
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export type Metadata = { collectionId: string; name?: string };

/** XMLHttpRequest, because fetch can't report how much of the body has been sent. */
function upload(file: File, metadata: Metadata, onProgress: (percent: number) => void) {
  return new Promise<KnowledgeDoc>((resolve, reject) => {
    const body = new FormData();
    body.set("collectionId", metadata.collectionId);
    if (metadata.name) body.set("name", metadata.name);
    body.set("file", file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${BASE}/upload`);
    for (const [name, value] of Object.entries(tenantHeaders())) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => event.lengthComputable && onProgress(Math.round((event.loaded / event.total) * 100));
    xhr.onerror = () => reject(new Error("Upload interrupted. Check your connection."));
    xhr.onload = () => {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && parsed) resolve(parsed as KnowledgeDoc);
      else reject(new Error(message(parsed as ErrorBody, xhr.status)));
    };
    xhr.send(body);
  });
}

export const knowledgeApi = {
  list: () => request<KnowledgeDoc[]>(""),
  create: (source: Record<string, unknown>) => request<KnowledgeDoc>("", { method: "POST", body: JSON.stringify(source) }),
  upload,
  remove: (id: string) => request<void>(`/${id}`, { method: "DELETE" }),
  retry: (id: string) => request<KnowledgeDoc>(`/${id}/retry`, { method: "POST" }),
};
