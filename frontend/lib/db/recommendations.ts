import { prisma } from "./prisma";
import { decodeRow } from "./decode";
import type { AIRecommendationRecord } from "./types";

export async function getRecommendationForCase(
  caseId: string
): Promise<AIRecommendationRecord | null> {
  const row = await prisma.ai_recommendations.findFirst({ where: { case_id: caseId } });
  if (!row) return null;
  return decodeRow("ai_recommendations", row) as unknown as AIRecommendationRecord;
}
