import { getRecommendationForCase } from "@/lib/db/recommendations";
import { getCaseNetworkSummary } from "@/lib/db/scoring";
import { listPatternsForCase } from "@/lib/db/patterns";
import { listGraphNodesForCase } from "@/lib/db/network";
import { AIInsightsView } from "@/components/screens/AIInsightsView";

export default async function AIInsightsPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const [recommendation, summary, patterns, nodes] = await Promise.all([
    getRecommendationForCase(caseId),
    getCaseNetworkSummary(caseId),
    listPatternsForCase(caseId),
    listGraphNodesForCase(caseId),
  ]);
  if (!recommendation) {
    return <div style={{ padding: 28, color: "var(--text-secondary)" }}>No insights generated yet for this case.</div>;
  }

  // entity_breakdowns is keyed by canonical_entity_id for counterparties but by
  // node_id for the subject — cover both (same fix as the Score Breakdown page).
  const labelById: Record<string, string> = {};
  for (const n of nodes) {
    if (n.canonical_entity_id) labelById[n.canonical_entity_id] = n.label;
    labelById[n.node_id] = n.label;
  }

  return <AIInsightsView caseId={caseId} recommendation={recommendation} summary={summary} patterns={patterns} labelById={labelById} />;
}
