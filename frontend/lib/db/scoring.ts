import { prisma } from "./prisma";
import { decodeRow } from "./decode";
import type { CaseNetworkSummaryRecord } from "./types";

export async function getCaseNetworkSummary(
  caseId: string
): Promise<CaseNetworkSummaryRecord | null> {
  const row = await prisma.case_network_summary.findUnique({ where: { case_id: caseId } });
  if (!row) return null;
  return decodeRow("case_network_summary", row) as unknown as CaseNetworkSummaryRecord;
}
