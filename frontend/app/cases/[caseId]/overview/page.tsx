import { getCaseWithCustomer } from "@/lib/db/cases";
import { getCaseNetworkSummary } from "@/lib/db/scoring";
import { getRecommendationForCase } from "@/lib/db/recommendations";
import { getSarFilingForCase } from "@/lib/db/sarFilings";
import { listPatternsForCase } from "@/lib/db/patterns";
import { listGraphNodesForCase } from "@/lib/db/network";
import { listTransactionsForCase } from "@/lib/db/transactions";
import { listAuditTrailForCase } from "@/lib/db/audit";
import { getEntityConsolidationDetails } from "@/lib/db/consolidation";
import { OverviewView } from "@/components/screens/OverviewView";

export default async function OverviewPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const result = await getCaseWithCustomer(caseId);
  if (!result) return null;
  const { case: caseRecord, customer } = result;

  const [summary, recommendation, sarFiling, patterns, nodes, transactions, auditTrail, consolidation] = await Promise.all([
    getCaseNetworkSummary(caseId),
    getRecommendationForCase(caseId),
    getSarFilingForCase(caseId),
    listPatternsForCase(caseId),
    listGraphNodesForCase(caseId),
    listTransactionsForCase(caseRecord.customer_id, caseRecord.review_period_start, caseRecord.review_period_end),
    listAuditTrailForCase(caseId),
    getEntityConsolidationDetails(caseId),
  ]);

  return (
    <OverviewView
      caseId={caseId}
      caseRecord={caseRecord}
      customer={customer}
      summary={summary}
      recommendation={recommendation}
      sarFiling={sarFiling}
      patterns={patterns}
      nodes={nodes}
      transactions={transactions}
      auditEntryCount={auditTrail.length}
      consolidation={consolidation}
    />
  );
}
