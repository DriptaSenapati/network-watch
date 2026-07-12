/**
 * Shared "why this number" text generation for ScoreBreakdown data — used by both
 * the Score Breakdown tab (full explainability report) and the Overview tab's Risk
 * Scoring card (one-line headline), so there's one source of truth for how a
 * composite score gets summarized in prose instead of two copies drifting apart.
 */
import type { ScoreBreakdown } from "@/lib/db/types";

export const round1 = (n: number) => Math.round(n * 10) / 10;
export const humanize = (s: string) => s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

export function buildCompositeNarrative(sb: ScoreBreakdown): string {
  const w = sb.weights_applied;
  const structureLabel = sb.structure_breakdown.matched_pattern_types.length
    ? `the Network Structure component (${sb.structure_breakdown.matched_pattern_types.map(humanize).join(", ")} pattern)`
    : "the Network Structure component";
  const parts = [
    { label: "the subject's own risk score", amount: (w.w1_subject ?? 0) * sb.subject_entity_score },
    { label: "the highest single contributing entity", amount: (w.w2_max_contribution ?? 0) * sb.max_contribution },
    { label: "the top contributing entities (averaged)", amount: (w.w3_top3_mean ?? 0) * sb.top3_mean_contribution },
    { label: structureLabel, amount: (w.w4_structure ?? 0) * sb.structure_score },
  ].sort((a, b) => b.amount - a.amount);

  const bonusSum = Object.values(sb.case_bonuses_applied).reduce((a, b) => a + b, 0);
  const bonusNote = bonusSum > 0 ? `, plus ${round1(bonusSum)} points of case bonuses` : "";
  const overrideNote =
    sb.overrides_triggered.length > 0
      ? ` An override (${sb.overrides_triggered.join(", ")}) raised the band because of a hard flag (sanctions or Tier-1 PEP) at hop ≤ 1.`
      : "";

  if (parts[0].amount <= 0) {
    return `Reached ${sb.band} (${Math.round(sb.composite_score)}/100) — no single component dominates; the score is spread thinly across subject risk, network contribution, and structure.${overrideNote}`;
  }
  return `Reached ${sb.band} (${Math.round(sb.composite_score)}/100) — driven primarily by ${parts[0].label} (${round1(parts[0].amount)} pts) and ${parts[1].label} (${round1(parts[1].amount)} pts)${bonusNote}.${overrideNote}`;
}
