import { cn } from "@/lib/cn";
import type { IconComponent } from "@/lib/agents/catalog";
import { statusMeta } from "@/lib/tools/catalog";
import type { Tool } from "@/lib/tools/types";

export function ToolIcon({ tool, size = "md" }: { tool: { icon: IconComponent; tone: string }; size?: "sm" | "md" | "lg" }) {
  const Icon = tool.icon;
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center",
        size === "sm" && "size-8 rounded-lg [&_svg]:size-4",
        size === "md" && "size-11 rounded-xl [&_svg]:size-5",
        size === "lg" && "size-14 rounded-2xl [&_svg]:size-7",
        tool.tone,
      )}
    >
      <Icon />
    </span>
  );
}

/** Connection status, "Disabled" when switched off, or "Saved" for tools that cannot run yet. */
export function ToolStatusBadge({ tool }: { tool: Tool }) {
  const meta = !tool.enabled
    ? { label: "Disabled", badge: "bg-muted text-muted-foreground", dot: "bg-subtle-foreground" }
    : !tool.executable
      ? { label: "Saved", badge: "bg-muted text-muted-foreground", dot: "bg-subtle-foreground" }
      : statusMeta[tool.status];
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-semibold", meta.badge)}>
      <span className={cn("size-1.5 rounded-full", meta.dot)} />
      {meta.label}
    </span>
  );
}
