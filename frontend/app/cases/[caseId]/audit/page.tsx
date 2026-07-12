import { listAuditTrailForCase } from "@/lib/db/audit";
import { AuditTrailView } from "@/components/screens/AuditTrailView";

export default async function AuditTrailPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const entries = await listAuditTrailForCase(caseId);
  return <AuditTrailView entries={entries} />;
}
