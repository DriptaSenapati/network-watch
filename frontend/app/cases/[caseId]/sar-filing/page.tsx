import { getCaseWithCustomer } from "@/lib/db/cases";
import { getSarFilingForCase } from "@/lib/db/sarFilings";
import { SARFilingView } from "@/components/screens/SARFilingView";

export default async function SARFilingPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const result = await getCaseWithCustomer(caseId);
  if (!result) return null;
  const filing = await getSarFilingForCase(caseId);
  if (!filing) {
    return (
      <div style={{ padding: 28, color: "var(--text-secondary)" }}>
        No draft SAR filing exists for this case. A filing is only drafted automatically when the pipeline&apos;s own
        recommendation is SAR.
      </div>
    );
  }
  return <SARFilingView caseId={caseId} caseRecord={result.case} customer={result.customer} filing={filing} />;
}
