import { listPatternsForCase } from "@/lib/db/patterns";
import { listGraphNodesForCase } from "@/lib/db/network";
import { PatternsView } from "@/components/screens/PatternsView";

export default async function PatternsPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const [patterns, nodes] = await Promise.all([listPatternsForCase(caseId), listGraphNodesForCase(caseId)]);
  const nodeLabels = Object.fromEntries(nodes.map((n) => [n.node_id, n.label]));
  return <PatternsView caseId={caseId} patterns={patterns} nodeLabels={nodeLabels} />;
}
