import { prisma } from "./prisma";
import { decodeRow } from "./decode";
import type { PatternRecord } from "./types";

export async function listPatternsForCase(caseId: string): Promise<PatternRecord[]> {
  const rows = await prisma.patterns.findMany({ where: { case_id: caseId } });
  return rows.map((r) => decodeRow("patterns", r) as unknown as PatternRecord);
}
