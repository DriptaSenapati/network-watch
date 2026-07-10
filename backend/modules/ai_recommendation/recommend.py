"""AI Recommendation Engine — synthesizes all signals into SAR / EDD / Dismiss with a
plain-language, auditable rationale that cites the ScoreBreakdown directly.

The decision itself is NEVER re-derived here — it's taken verbatim from
CaseNetworkSummary.band, which Risk Scoring already computed from scoring_config.yaml's
thresholds. This module's only job is confidence estimation and narrative generation.

Narrative generation prefers an OpenAI call (OPENAI_API_KEY from env) but falls back to
a deterministic template — built from the same breakdown numbers the LLM prompt would
have used — when no key is configured or the call fails, so the pipeline always
completes without a network dependency.

Downstream impact: sar_filings is only created when decision == SAR (the conditional
edge in pipeline_graph). The Copilot reads AIRecommendation.narrative and cites the
same ScoreBreakdown when investigators ask "why."
"""
from __future__ import annotations

import os
import uuid
from datetime import datetime, timezone
from typing import Optional

from backend.config import ScoringConfig
from backend.models.base import Case, Customer
from backend.models.enrichment import SarFiling
from backend.models.pattern import PatternRecord
from backend.models.scoring import AIRecommendation, CaseNetworkSummary, ScoreBreakdown

_DETERMINISTIC_MODEL_LABEL = "deterministic-template"


def compute_confidence(composite_score: float, config: ScoringConfig) -> float:
    sar_min, edd_min = config.bands.sar_min, config.bands.edd_min
    if composite_score >= sar_min:
        span = max(1.0, 100.0 - sar_min)
        margin = (composite_score - sar_min) / span
    elif composite_score >= edd_min:
        span = max(1.0, sar_min - edd_min)
        margin = min(composite_score - edd_min, sar_min - composite_score) / (span / 2)
    else:
        span = max(1.0, edd_min)
        margin = (edd_min - composite_score) / span
    return round(min(0.99, max(0.5, 0.5 + 0.45 * margin)), 2)


def _breakdown_summary_lines(breakdown: ScoreBreakdown, patterns: list[PatternRecord]) -> list[str]:
    lines = [
        f"Composite case score: {breakdown.composite_score:.2f} "
        f"(band: {breakdown.band}, config {breakdown.config_version})",
        f"Subject entity score: {breakdown.subject_entity_score:.1f}",
        f"Max counterparty contribution: {breakdown.max_contribution:.1f}",
        f"Top-3 mean counterparty contribution: {breakdown.top3_mean_contribution:.1f}",
        f"Structure score: {breakdown.structure_score:.1f}",
    ]
    if breakdown.case_bonuses_applied:
        lines.append("Case bonuses: " + ", ".join(f"{k}=+{v}" for k, v in breakdown.case_bonuses_applied.items()))
    if breakdown.overrides_triggered:
        lines.append("Overrides triggered: " + ", ".join(breakdown.overrides_triggered))
    for p in patterns:
        corrob = "DRA-corroborated" if p.dra_corroborated else "not DRA-corroborated"
        lines.append(f"Pattern: {p.pattern_type} (weight {p.pattern_weight}, {corrob}) — {p.description}")
    for eb in breakdown.entity_breakdowns:
        if eb.entity_score > 0:
            sig_str = ", ".join(f"{s.signal}=+{s.points:g}" for s in eb.signals)
            lines.append(
                f"Entity {eb.canonical_entity_id} (hop {eb.hop}): score {eb.entity_score:.1f} -> "
                f"contribution {eb.contribution:.1f} [{sig_str}]"
            )
    return lines


def generate_narrative_deterministic(
    case: Case, customer: Customer, summary: CaseNetworkSummary,
    breakdown: ScoreBreakdown, patterns: list[PatternRecord],
) -> str:
    lines = [
        f"Recommendation: {summary.band} for case {case.case_id} (subject: {customer.full_name}).",
        "",
        "Score decomposition:",
    ] + [f"  - {line}" for line in _breakdown_summary_lines(breakdown, patterns)]
    return "\n".join(lines)


def _try_openai_narrative(
    case: Case, customer: Customer, summary: CaseNetworkSummary,
    breakdown: ScoreBreakdown, patterns: list[PatternRecord],
) -> Optional[str]:
    api_key = os.environ.get("OPENAI_API_KEY")
    if not api_key:
        return None
    try:
        from openai import OpenAI
        client = OpenAI(api_key=api_key)
        breakdown_text = "\n".join(_breakdown_summary_lines(breakdown, patterns))
        prompt = (
            f"You are an AML investigator's assistant. Write a concise, plain-language "
            f"rationale (4-8 sentences) for a {summary.band} recommendation on case "
            f"{case.case_id}, subject {customer.full_name}. You MUST cite the specific "
            f"numbers below directly (score values, pattern names, hop distances) rather "
            f"than paraphrasing generically — every claim must be traceable to a line "
            f"below. Do not invent any fact not present here.\n\n{breakdown_text}"
        )
        response = client.chat.completions.create(
            model="gpt-4o-mini",
            messages=[{"role": "user", "content": prompt}],
            temperature=0.2,
            max_tokens=500,
        )
        return response.choices[0].message.content
    except Exception:
        return None


def make_recommendation(
    case: Case, customer: Customer, summary: CaseNetworkSummary,
    breakdown: ScoreBreakdown, patterns: list[PatternRecord], config: ScoringConfig,
    now: Optional[datetime] = None,
) -> AIRecommendation:
    now = now or datetime.now(timezone.utc)
    narrative = _try_openai_narrative(case, customer, summary, breakdown, patterns)
    model_used = "gpt-4o-mini" if narrative else _DETERMINISTIC_MODEL_LABEL
    if narrative is None:
        narrative = generate_narrative_deterministic(case, customer, summary, breakdown, patterns)

    return AIRecommendation(
        recommendation_id=f"REC-{uuid.uuid4().hex[:12].upper()}",
        case_id=case.case_id,
        decision=summary.band,
        confidence=compute_confidence(summary.composite_score, config),
        narrative=narrative,
        model_used=model_used,
        cites_score_breakdown=True,
        created_at=now,
    )


def build_sar_filing(
    case: Case, breakdown: ScoreBreakdown, patterns: list[PatternRecord],
    now: Optional[datetime] = None,
) -> SarFiling:
    now = now or datetime.now(timezone.utc)
    supporting_transaction_ids = sorted({tid for p in patterns for tid in p.transaction_ids})
    supporting_entity_ids = sorted({
        eid for p in patterns for eid in p.participant_canonical_entity_ids
    } | {eb.canonical_entity_id for eb in breakdown.entity_breakdowns if eb.entity_score > 0})

    narrative = (
        f"Suspicious Activity Report supporting narrative for case {case.case_id}. "
        f"Composite risk score {breakdown.composite_score:.2f} (SAR band). "
        + "; ".join(f"{p.pattern_type}: {p.description}" for p in patterns)
    )

    return SarFiling(
        sar_filing_id=f"SAR-{uuid.uuid4().hex[:12].upper()}",
        case_id=case.case_id,
        filing_status="Draft",
        narrative=narrative,
        supporting_transaction_ids=supporting_transaction_ids,
        supporting_canonical_entity_ids=supporting_entity_ids,
        jurisdiction=case.case_jurisdiction,
        regulator="NCA" if case.case_jurisdiction == "GB" else "Local FIU",
        created_at=now,
    )
