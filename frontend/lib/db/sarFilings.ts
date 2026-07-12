import { prisma } from "./prisma";
import { decodeRow } from "./decode";
import type { SarFilingRecord } from "./types";

export async function getSarFilingForCase(caseId: string): Promise<SarFilingRecord | null> {
  const row = await prisma.sar_filings.findFirst({ where: { case_id: caseId } });
  if (!row) return null;
  return decodeRow("sar_filings", row) as unknown as SarFilingRecord;
}
