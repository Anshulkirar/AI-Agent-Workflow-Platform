"use client";

import { useState } from "react";
import { platform } from "./api";

/** Always on screen while an administrator is looking at someone else's account. */
export function ImpersonationBanner({ email, until }: { email: string; until: string }) {
  const [error, setError] = useState<string | null>(null);
  const stop = async () => {
    try {
      await platform("POST", "impersonation/stop");
      window.location.assign("/platform/admin");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't stop. Sign out instead.");
    }
  };
  return (
    <div role="alert" className="fixed inset-x-0 bottom-0 z-50 flex flex-wrap items-center justify-center gap-3 bg-amber-500 px-4 py-2 text-sm font-medium text-slate-950">
      <span>
        Viewing as {email}, read-only, until{" "}
        <time suppressHydrationWarning>{new Date(until).toLocaleTimeString()}</time>.
      </span>
      {error && <span>{error}</span>}
      <button type="button" onClick={stop} className="rounded-lg bg-slate-950 px-3 py-1 text-xs font-semibold text-white">
        Stop viewing
      </button>
    </div>
  );
}
