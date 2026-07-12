/**
 * Shared "why this decision" text generation — used by both the Score Breakdown
 * tab (full evidence report) and the Overview tab's AI Decision card (one-line
 * headline), so there's one source of truth instead of two copies drifting apart.
 *
 * The AI Risk Decision Engine already produces a well-formed executive_summary
 * (LLM or fallback engine both emit one — see backend/models/scoring.py), so this
 * module's job is just to front it with the decision/risk-level headline, not to
 * re-derive a narrative from raw numbers the way the old formula-based version did.
 */
import type { AIRecommendationRecord } from "@/lib/db/types";

export const round1 = (n: number) => Math.round(n * 10) / 10;
export const humanize = (s: string) => s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

export function buildCompositeNarrative(rec: AIRecommendationRecord): string {
  const overrideNote =
    rec.overrides_triggered.length > 0
      ? ` A compliance override (${rec.overrides_triggered.join(", ")}) raised the decision because of a hard flag (sanctions or Tier-1 PEP) at hop ≤ 1.`
      : "";
  return `${rec.decision} — ${rec.overall_risk_level} risk (AI risk score ${rec.ai_risk_score}/100). ${rec.executive_summary}${overrideNote}`;
}
