import { notFound } from "next/navigation";
import { getCaseWithCustomer } from "@/lib/db/cases";
import { getCaseNetworkSummary } from "@/lib/db/scoring";
import { getRecommendationForCase } from "@/lib/db/recommendations";
import { listPatternsForCase } from "@/lib/db/patterns";
import { CaseHeader } from "@/components/layout/CaseHeader";
import { AssistantWidget } from "@/components/layout/AssistantWidget";

export default async function CaseLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ caseId: string }>;
}) {
  const { caseId } = await params;
  const result = await getCaseWithCustomer(caseId);
  if (!result) notFound();

  const [summary, recommendation, patterns] = await Promise.all([
    getCaseNetworkSummary(caseId),
    getRecommendationForCase(caseId),
    listPatternsForCase(caseId),
  ]);

  return (
    <div style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column" }}>
      <CaseHeader
        caseRecord={result.case}
        customer={result.customer}
        summary={summary}
        recommendation={recommendation}
        patternCount={patterns.length}
      />
      <div style={{ flex: 1, display: "flex", flexDirection: "column" }}>{children}</div>
      <AssistantWidget caseId={caseId} />
    </div>
  );
}
