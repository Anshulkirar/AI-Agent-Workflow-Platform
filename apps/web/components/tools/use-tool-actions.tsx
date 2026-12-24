"use client";

import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { toast } from "@/lib/toast";
import { toolStore } from "@/lib/tools/store";
import type { Tool } from "@/lib/tools/types";

const failed = (title: string) => (error: unknown) =>
  toast({ tone: "error", title, description: error instanceof Error ? error.message : "Request failed." });

/** Connection test, enable/disable and disconnect, shared by the list and the detail page. */
export function useToolActions(onRemoved?: () => void) {
  const [testing, setTesting] = useState<string | null>(null);
  const [pending, setPending] = useState<Tool | null>(null);
  const [open, setOpen] = useState(false);

  const test = async (tool: Tool) => {
    setTesting(tool.id);
    try {
      const result = await toolStore.test(tool.id);
      toast(
        result.status === "connected"
          ? { title: `${tool.name} connected` }
          : { tone: "error", title: `${tool.name} couldn't connect`, description: result.lastError ?? undefined },
      );
    } catch (error) {
      failed("Couldn't test the connection")(error);
    } finally {
      setTesting(null);
    }
  };

  const setEnabled = (tool: Tool, enabled: boolean) => {
    toolStore.update(tool.id, { enabled }).catch(failed(`Couldn't ${enabled ? "enable" : "disable"} ${tool.name}`));
  };

  const requestRemove = (tool: Tool) => {
    setPending(tool);
    setOpen(true);
  };

  const dialog = (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      title={`Disconnect ${pending?.name ?? "tool"}?`}
      description="Its settings and saved credentials are deleted, and agents using it can no longer call it. This can't be undone."
      confirmLabel="Disconnect"
      onConfirm={() => {
        if (!pending) return;
        toolStore.remove(pending.id).then(() => {
          toast({ title: `${pending.name} disconnected` });
          onRemoved?.();
        }, failed(`Couldn't disconnect ${pending.name}`));
      }}
    />
  );

  return { test, testing, setEnabled, requestRemove, dialog };
}
