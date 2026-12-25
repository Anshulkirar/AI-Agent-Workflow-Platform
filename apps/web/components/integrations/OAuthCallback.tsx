"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { buttonVariants } from "@/components/ui/button";
import { oauthApi } from "@/lib/integrations/oauth";
import { toast } from "@/lib/toast";

/** Where the provider sends the browser back. Finishes the sign-in with this user's session. */
export function OAuthCallback({ code, state, error }: { code?: string; state?: string; error?: string }) {
  const router = useRouter();
  const [failure, setFailure] = useState<string | null>(
    error ? (error === "access_denied" ? "You cancelled the sign-in." : "The provider didn't complete the sign-in.") : null,
  );
  // The state works once, so a re-run of the effect must not send it twice.
  const sent = useRef(false);

  useEffect(() => {
    if (error || sent.current) return;
    sent.current = true;
    if (!code || !state) {
      router.replace("/integrations");
      return;
    }
    oauthApi.complete(state, code).then(
      ({ integrationId, accountName }) => {
        toast({ title: "Connected", description: accountName });
        // `replace` also removes the code from the browser's history.
        router.replace(`/integrations?connect=${integrationId}`);
      },
      (reason: Error) => setFailure(reason.message),
    );
  }, [code, state, error, router]);

  return (
    <div className="flex flex-col items-center gap-4 rounded-2xl border border-dashed border-border px-6 py-20 text-center">
      {failure ? (
        <>
          <p role="alert" className="max-w-sm text-sm text-danger">
            {failure}
          </p>
          <Link href="/integrations" className={buttonVariants({ variant: "secondary" })}>
            Back to integrations
          </Link>
        </>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          Finishing the connection…
        </p>
      )}
    </div>
  );
}
