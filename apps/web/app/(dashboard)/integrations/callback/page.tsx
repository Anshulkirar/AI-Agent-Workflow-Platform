import { OAuthCallback } from "@/components/integrations/OAuthCallback";

export const metadata = { title: "Connecting…" };

type Props = { searchParams: Promise<{ code?: string; state?: string; error?: string }> };

export default async function Page({ searchParams }: Props) {
  return <OAuthCallback {...await searchParams} />;
}
