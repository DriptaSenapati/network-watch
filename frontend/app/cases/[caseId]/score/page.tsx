import { getCaseDossier } from "@/lib/db/dossier";
import { getRecommendationForCase } from "@/lib/db/recommendations";
import { ScoreBreakdownView } from "@/components/screens/ScoreBreakdownView";

export default async function ScoreBreakdownPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const [dossier, recommendation] = await Promise.all([getCaseDossier(caseId), getRecommendationForCase(caseId)]);
  if (!dossier || !recommendation) {
    return <div style={{ padding: 28, color: "var(--text-secondary)" }}>No AI risk assessment computed yet for this case.</div>;
  }

  return <ScoreBreakdownView caseId={caseId} dossier={dossier} recommendation={recommendation} />;
}
