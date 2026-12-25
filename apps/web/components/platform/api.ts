"use client";

import { useCallback, useEffect, useState } from "react";
import type { ApiErrorBody, ErrorCode } from "@agentflow/types";

export class PlatformError extends Error {
  constructor(
    readonly code: ErrorCode | undefined,
    message: string,
  ) {
    super(message);
    this.name = "PlatformError";
  }
}

export async function platform<T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
  const response = await fetch(`/api/v1/platform/${path}`, {
    method,
    cache: "no-store",
    headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }).catch(() => {
    throw new PlatformError("SERVICE_UNAVAILABLE", "Can't reach the server.");
  });
  if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T;
  const payload = (await response.json().catch(() => null)) as ApiErrorBody | null;
  throw new PlatformError(
    payload?.error.code,
    payload?.error.details?.map((detail) => detail.message).join(" ") ?? payload?.error.message ?? "Something went wrong.",
  );
}

export type Page<T> = { total: number; page: number; pageSize: number; items: T[] };

/** Loads `path`, again when it changes or `reload` is called. Keeps the old result while loading. */
export function useAdminData<T>(path: string) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: T; error?: string } | null>(null);
  const key = `${path}#${version}`;

  useEffect(() => {
    let active = true;
    platform<T>("GET", `admin/${path}`).then(
      (data) => active && setResult({ key, data }),
      (error: Error) => active && setResult({ key, error: error.message }),
    );
    return () => {
      active = false;
    };
  }, [path, key]);

  return {
    data: result?.data,
    error: result?.key === key ? result?.error : undefined,
    loading: result?.key !== key,
    reload: useCallback(() => setVersion((current) => current + 1), []),
  };
}
