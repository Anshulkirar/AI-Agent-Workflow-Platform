import { useEffect, useSyncExternalStore } from "react";
import { activeWorkspaceId } from "@/lib/organizations/tenant";

export type ListState<T> = {
  items: T[];
  status: "loading" | "ready" | "error";
  error: string | null;
};

const LOADING: ListState<never> = { items: [], status: "loading", error: null };

/**
 * A server-owned list shared by every component that shows it. Held in memory only, and tied to the
 * workspace it was loaded for, so switching workspace never shows the previous one's data.
 */
export function createRemoteList<T extends { id: string }>(fetchItems: () => Promise<T[]>) {
  let state: ListState<T> = LOADING;
  let workspace: string | undefined;
  let pending: Promise<void> | null = null;
  /** Bumped by every local change, so a list fetched before it is not applied over it. */
  let version = 0;
  const listeners = new Set<() => void>();

  const publish = (next: ListState<T>) => {
    state = next;
    listeners.forEach((listener) => listener());
  };
  const current = () => (workspace === activeWorkspaceId() ? state : (LOADING as ListState<T>));

  function load(): Promise<void> {
    const scope = activeWorkspaceId();
    if (scope !== workspace) {
      workspace = scope;
      pending = null;
      publish(LOADING);
    }
    if (pending) return pending;
    const startedAt = version;
    const request: Promise<void> = fetchItems()
      .then(
        (items) => {
          if (workspace !== scope) return;
          if (version !== startedAt) {
            pending = null;
            return load();
          }
          publish({ items, status: "ready", error: null });
        },
        (error: unknown) => {
          if (workspace !== scope) return;
          const message = error instanceof Error ? error.message : "Request failed.";
          // A failed refresh keeps what is already on screen.
          publish({ items: state.items, status: state.status === "ready" ? "ready" : "error", error: message });
        },
      )
      .finally(() => {
        if (pending === request) pending = null;
      });
    pending = request;
    return request;
  }

  function change(transform: (items: T[]) => T[]) {
    version++;
    publish({ ...state, items: transform(state.items) });
  }

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };

  function useList() {
    const snapshot = useSyncExternalStore(subscribe, current, () => LOADING as ListState<T>);
    const scope = activeWorkspaceId();
    useEffect(() => {
      void load();
    }, [scope]);
    return snapshot;
  }

  return { useList, load, change, read: () => current().items, workspace: () => workspace };
}
