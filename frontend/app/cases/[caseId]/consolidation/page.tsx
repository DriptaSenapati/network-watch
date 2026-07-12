import { getEntityConsolidationDetails } from "@/lib/db/consolidation";
import { EntityConsolidationView } from "@/components/screens/EntityConsolidationView";

export default async function EntityConsolidationPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const details = await getEntityConsolidationDetails(caseId);
  return <EntityConsolidationView details={details} />;
}
