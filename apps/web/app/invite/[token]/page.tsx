import { redirect } from "next/navigation";
import { AcceptInvitation } from "@/components/organizations/AcceptInvitation";
import { Logo } from "@/components/ui/Logo";
import { getCurrentUser } from "@/lib/auth/server";

// The token in this URL is a credential: keep it out of Referer headers and search engines.
export const metadata = { title: "Invitation", referrer: "no-referrer", robots: { index: false } };

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const user = await getCurrentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/invite/${token}`)}`);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-8 px-4">
      <Logo />
      <AcceptInvitation token={token} email={user.email} />
    </main>
  );
}
