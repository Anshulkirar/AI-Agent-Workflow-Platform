import { RunsList } from "@/components/runs/RunsList";

export const metadata = { title: "Runs" };

export default async function RunsPage({ searchParams }: { searchParams: Promise<{ source?: string; new?: string }> }) {
  const { source, new: agentId } = await searchParams;
  return <RunsList initialSource={source} initialAgent={agentId} />;
}
