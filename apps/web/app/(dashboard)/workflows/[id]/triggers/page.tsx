import { WorkflowTriggers } from "@/components/workflows/WorkflowTriggers";

export const metadata = { title: "Workflow triggers" };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <WorkflowTriggers workflowId={id} />;
}
