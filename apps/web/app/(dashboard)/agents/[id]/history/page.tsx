import { AgentHistory } from "@/components/agents/history/AgentHistory";

export const metadata = { title: "Agent history" };

export default async function HistoryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AgentHistory id={id} />;
}
