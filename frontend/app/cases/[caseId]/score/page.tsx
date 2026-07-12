import { getCaseNetworkSummary } from "@/lib/db/scoring";
import { listGraphNodesForCase } from "@/lib/db/network";
import { ScoreBreakdownView } from "@/components/screens/ScoreBreakdownView";

export default async function ScoreBreakdownPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const [summary, nodes] = await Promise.all([getCaseNetworkSummary(caseId), listGraphNodesForCase(caseId)]);
  if (!summary) {
    return <div style={{ padding: 28, color: "var(--text-secondary)" }}>No score computed yet for this case.</div>;
  }

  // entity_breakdowns is keyed by canonical_entity_id for counterparties, but by
  // node_id for the subject (risk_scoring/score.py's score_key = entity_id or
  // node.node_id) — cover both so the subject's row doesn't fall back to a raw ID.
  // Resolved to a plain object here (server side) since functions can't cross the
  // server/client boundary as props.
  const labelById: Record<string, string> = {};
  for (const n of nodes) {
    if (n.canonical_entity_id) labelById[n.canonical_entity_id] = n.label;
    labelById[n.node_id] = n.label;
  }

  return <ScoreBreakdownView caseId={caseId} summary={summary} labelById={labelById} />;
}
