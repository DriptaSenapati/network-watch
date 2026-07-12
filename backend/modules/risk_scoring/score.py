"""Risk Scoring — the deterministic FALLBACK engine, used by
`ai_risk_assessment.run_fallback_assessment` only when no LLM (OPENAI_API_KEY) is
available. The primary decision path is the AI Risk Decision Engine
(`backend/modules/ai_risk_assessment/assess.py`), which sends the same CaseDossier
this module would otherwise score to an LLM at temperature 0 instead. This module
exists so offline dev and CI stay fully deterministic and reproducible — every
number here still traces back to scoring_config.yaml.

Level 1 (entity_score): additive sum of enrichment signals (sanctions/PEP/adverse
media/internal watchlist/FATF/KYC gap), pattern_participant (from Pattern Detection),
prior-case linkage points (computed here from each PRIOR_CASE graph node's factual
metadata, attributed to whichever entity node it's actually linked to via
`linked_entity_node_id` — not always the subject), and two transaction-derived
signals computed here — unexplained_volume (a high-value transaction touching the
entity with a generic, non-descriptive narrative) and cash_intensity_anomaly
(repeated cash transactions). Sanctions sets a floor of 90 rather than adding.

Level 2 (contribution): hop-decayed, except sanctions-at-hop<=1 and pattern
participants, which take the full entity_score with no decay — without that
exemption, hop distance could pull a genuine sanctions hit below the SAR band, which
CLAUDE.md calls out as a modelling bug, not a feature.

Level 3 (composite): w1*subject + w2*max_contribution + w3*top3_mean_contribution +
w4*structure_score + case_bonuses, clamped to 100. Max + mean-of-top-3 (not a plain
average) is deliberate: one sanctioned counterparty among many clean ones must
dominate the score, but breadth of risk should still register.

Downstream impact: `ai_risk_assessment.run_fallback_assessment` translates this
module's ScoreBreakdown into the exact same AIRecommendation shape the LLM would
produce (decision, risky_entities, risky_edges, key_evidence) — nothing outside
this module and that translation step ever sees a ScoreBreakdown directly.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from backend.config import ScoringConfig
from backend.models.base import Case, Transaction
from backend.models.enrichment import CounterpartyEnrichment
from backend.models.graph import GraphNode
from backend.models.pattern import PatternRecord
from backend.models.scoring import (
    Decision,
    EntityScoreBreakdown,
    EntitySignalContribution,
    ScoreBreakdown,
    StructureScoreBreakdown,
)

_GENERIC_NARRATIVE_TERMS = {
    "consulting services", "advisory fee", "professional services",
    "miscellaneous", "general payment", "services rendered", "misc fee",
}
_MIN_CASH_TXNS_FOR_ANOMALY = 3
_DECISION_TO_DISPOSITION = {
    "SAR": "SAR_FILED",
    "EDD": "ESCALATED",
    "Dismiss": "DISMISSED",
}


def _disposition_weight(investigator_decision: Optional[str], config: ScoringConfig) -> float:
    key = _DECISION_TO_DISPOSITION.get(investigator_decision or "", None)
    if key is None:
        return 0.0
    return getattr(config.entity_signals.disposition_weights, key)


def compute_prior_case_contribution(months_old: float, disposition_weight: float, config: ScoringConfig) -> float:
    months_old = max(0.0, min(12.0, months_old))
    decay = 1 - 0.75 * (months_old / 12.0)
    return config.entity_signals.prior_case_base * disposition_weight * decay


def compute_prior_case_points_by_node_id(
    case: Case, graph_nodes: list[GraphNode], prior_cases_by_id: dict[str, Case], config: ScoringConfig,
) -> dict[str, float]:
    """Folds each PRIOR_CASE node's contribution onto the specific entity node it's
    actually linked to (`linked_entity_node_id`) — subject-level links resolve to
    the subject, network-level (cross-case) links resolve to the specific shared
    counterparty, never blindly onto the subject regardless of which entity the
    link is about. A still-open prior case has no final disposition to weight by,
    so it contributes nothing here — only a Closed prior case's investigator_decision
    is a real, final signal (see DossierPriorCaseLink for the same rule on the LLM
    path)."""
    points_by_node_id: dict[str, float] = {}
    for n in graph_nodes:
        if n.entity_type != "PRIOR_CASE" or not n.linked_entity_node_id:
            continue
        prior = prior_cases_by_id.get(n.prior_case_id or "")
        if prior is None or prior.case_status != "Closed":
            continue
        reference_date = prior.case_close_date or prior.case_open_date
        months_old = (case.dra_trigger_date - reference_date).days / 30.44
        points = compute_prior_case_contribution(months_old, _disposition_weight(prior.investigator_decision, config), config)
        points_by_node_id[n.linked_entity_node_id] = points_by_node_id.get(n.linked_entity_node_id, 0.0) + points
    return points_by_node_id


def _has_unexplained_volume(entity_transactions: list[Transaction]) -> bool:
    return any(
        t.high_value_flag and t.transaction_narrative
        and t.transaction_narrative.strip().lower() in _GENERIC_NARRATIVE_TERMS
        for t in entity_transactions
    )


def _has_cash_intensity_anomaly(entity_transactions: list[Transaction]) -> bool:
    return sum(1 for t in entity_transactions if t.cash_transaction_flag) >= _MIN_CASH_TXNS_FOR_ANOMALY


def compute_entity_score(
    entity_id: str,
    enrichment: dict[str, CounterpartyEnrichment],
    is_pattern_participant: bool,
    prior_case_points: float,
    entity_transactions: list[Transaction],
    config: ScoringConfig,
) -> tuple[float, list[EntitySignalContribution], bool]:
    signals: list[EntitySignalContribution] = []
    e = enrichment.get(entity_id)
    other_total = 0.0
    sanctions_floor_applied = False

    if e is not None:
        if e.sanctions_flag:
            sanctions_floor_applied = True
            signals.append(EntitySignalContribution(
                signal="sanctions_floor", points=config.entity_signals.sanctions_floor,
                detail=e.sanctions_details,
            ))
        if e.pep_flag:
            pts = (
                config.entity_signals.pep_tier1 if e.pep_tier == 1
                else config.entity_signals.pep_tier2 if e.pep_tier == 2 else 0.0
            )
            if pts:
                signals.append(EntitySignalContribution(signal=f"pep_tier{e.pep_tier}", points=pts, detail=e.pep_details))
                other_total += pts
        if e.internal_watchlist_flag:
            pts = config.entity_signals.internal_watchlist
            signals.append(EntitySignalContribution(signal="internal_watchlist", points=pts))
            other_total += pts
        if e.adverse_media_flag:
            severity = e.adverse_media_severity or "medium"
            pts = getattr(config.entity_signals.adverse_media, severity, config.entity_signals.adverse_media.medium)
            signals.append(EntitySignalContribution(signal="adverse_media", points=pts, detail=severity))
            other_total += pts
        if e.fatf_country_flag == "grey":
            pts = config.entity_signals.fatf_grey
            signals.append(EntitySignalContribution(signal="fatf_grey", points=pts))
            other_total += pts
        elif e.fatf_country_flag == "black":
            pts = config.entity_signals.fatf_black
            signals.append(EntitySignalContribution(signal="fatf_black", points=pts))
            other_total += pts
        if e.kyc_gap_flag:
            pts = config.entity_signals.kyc_gap
            signals.append(EntitySignalContribution(signal="kyc_gap", points=pts))
            other_total += pts

    if is_pattern_participant:
        pts = config.entity_signals.pattern_participant
        signals.append(EntitySignalContribution(signal="pattern_participant", points=pts))
        other_total += pts

    if prior_case_points:
        signals.append(EntitySignalContribution(signal="prior_case_base", points=prior_case_points))
        other_total += prior_case_points

    if _has_unexplained_volume(entity_transactions):
        pts = config.entity_signals.unexplained_volume
        signals.append(EntitySignalContribution(signal="unexplained_volume", points=pts))
        other_total += pts

    if _has_cash_intensity_anomaly(entity_transactions):
        pts = config.entity_signals.cash_intensity_anomaly
        signals.append(EntitySignalContribution(signal="cash_intensity_anomaly", points=pts))
        other_total += pts

    if sanctions_floor_applied:
        entity_score = min(100.0, max(config.entity_signals.sanctions_floor, other_total))
    else:
        entity_score = min(100.0, other_total)

    return entity_score, signals, sanctions_floor_applied


def compute_contribution(
    entity_score: float,
    hop: int,
    sanctions_floor_applied: bool,
    is_pattern_participant: bool,
    is_hard_flagged: bool,
    config: ScoringConfig,
) -> tuple[float, bool, float, bool]:
    """Returns (contribution, decay_exempt, decay_factor, hard_flag_floor_applied)."""
    decay_exempt = (sanctions_floor_applied and hop <= 1) or is_pattern_participant
    decay_factor = 1.0 if decay_exempt else config.hop_decay_base ** hop
    contribution = entity_score * decay_factor
    hard_flag_floor_applied = False
    if is_hard_flagged and config.hard_flag_floor > contribution:
        hard_flag_floor_applied = True
        contribution = config.hard_flag_floor
    return contribution, decay_exempt, decay_factor, hard_flag_floor_applied


def compute_structure_score(patterns: list[PatternRecord], case: Case, config: ScoringConfig) -> tuple[float, StructureScoreBreakdown]:
    if not patterns:
        breakdown = StructureScoreBreakdown(
            matched_pattern_types=[], matched_pattern_weights=[], max_pattern_weight=0.0,
            other_pattern_weighted_sum=0.0, dra_corroboration_points=0.0,
            dra_standalone_points=0.0, structure_score=0.0,
        )
        return 0.0, breakdown

    weights = sorted((p.pattern_weight for p in patterns), reverse=True)
    max_weight = weights[0]
    other_weighted_sum = 0.5 * sum(weights[1:])
    dra_corroboration_points = config.structure.dra_corroboration_factor * sum(
        p.pattern_weight for p in patterns if p.dra_corroborated
    )
    dra_standalone_points = (case.dra_trigger_score / 100.0) * config.structure.dra_standalone_factor
    raw = max_weight + other_weighted_sum + dra_corroboration_points + dra_standalone_points
    structure_score = min(config.structure.cap, raw)

    breakdown = StructureScoreBreakdown(
        matched_pattern_types=[p.pattern_type for p in patterns],
        matched_pattern_weights=weights,
        max_pattern_weight=max_weight,
        other_pattern_weighted_sum=other_weighted_sum,
        dra_corroboration_points=dra_corroboration_points,
        dra_standalone_points=dra_standalone_points,
        structure_score=structure_score,
    )
    return structure_score, breakdown


def compute_case_score(
    case: Case,
    graph_nodes: list[GraphNode],
    enrichment: dict[str, CounterpartyEnrichment],
    patterns: list[PatternRecord],
    transactions: list[Transaction],
    txn_to_entity: dict[str, str],
    prior_cases_by_id: dict[str, Case],
    config: ScoringConfig,
    now: Optional[datetime] = None,
) -> ScoreBreakdown:
    now = now or datetime.now(timezone.utc)
    pattern_participant_ids = {eid for p in patterns for eid in p.participant_canonical_entity_ids}

    txns_by_entity: dict[str, list[Transaction]] = {}
    for t in transactions:
        eid = txn_to_entity.get(t.transaction_id)
        if eid:
            txns_by_entity.setdefault(eid, []).append(t)

    prior_case_points_by_node_id = compute_prior_case_points_by_node_id(case, graph_nodes, prior_cases_by_id, config)

    entity_breakdowns: list[EntityScoreBreakdown] = []
    contributions_by_entity: dict[str, float] = {}
    subject_entity_score = 0.0
    hard_flagged_hop_le_1_sanctions = False
    hard_flagged_hop_le_1_pep_tier1 = False

    for node in graph_nodes:
        if node.entity_type == "PRIOR_CASE" or node.is_supernode:
            continue

        is_subject = node.entity_type == "SUBJECT"
        entity_id = node.canonical_entity_id if not is_subject else None
        # The subject is party to every transaction in the case (each row's
        # customer_id IS the subject); counterparties only see their own linked rows.
        entity_transactions = transactions if is_subject else txns_by_entity.get(entity_id, [])
        prior_points = prior_case_points_by_node_id.get(node.node_id, 0.0)
        is_pattern_participant = bool(entity_id and entity_id in pattern_participant_ids) or node.pattern_participant

        score_key = entity_id or node.node_id
        entity_score, signals, sanctions_floor_applied = compute_entity_score(
            score_key, enrichment, is_pattern_participant, prior_points, entity_transactions, config,
        )

        e = enrichment.get(score_key)
        is_hard_flagged = bool(e and (e.sanctions_flag or (e.pep_flag and e.pep_tier == 1) or e.internal_watchlist_flag))
        if node.hop <= 1:
            if e and e.sanctions_flag:
                hard_flagged_hop_le_1_sanctions = True
            if e and e.pep_flag and e.pep_tier == 1:
                hard_flagged_hop_le_1_pep_tier1 = True

        contribution, decay_exempt, decay_factor, hard_flag_floor_applied = compute_contribution(
            entity_score, node.hop, sanctions_floor_applied, is_pattern_participant, is_hard_flagged, config,
        )

        entity_breakdowns.append(EntityScoreBreakdown(
            canonical_entity_id=score_key,
            signals=signals,
            entity_score=entity_score,
            sanctions_floor_applied=sanctions_floor_applied,
            hop=node.hop,
            decay_exempt=decay_exempt,
            decay_factor=decay_factor,
            hard_flag_floor_applied=hard_flag_floor_applied,
            contribution=contribution,
        ))

        if is_subject:
            subject_entity_score = entity_score
        else:
            contributions_by_entity[score_key] = contribution

    sorted_contributions = sorted(contributions_by_entity.values(), reverse=True)
    max_contribution = sorted_contributions[0] if sorted_contributions else 0.0
    top3 = sorted_contributions[:3]
    top3_mean_contribution = sum(top3) / len(top3) if top3 else 0.0

    structure_score, structure_breakdown = compute_structure_score(patterns, case, config)

    case_bonuses_applied: dict[str, float] = {}
    if hard_flagged_hop_le_1_sanctions:
        case_bonuses_applied["sanctions_hop_le_1"] = config.case_bonuses.sanctions_hop_le_1
    if hard_flagged_hop_le_1_pep_tier1:
        case_bonuses_applied["pep_tier1_hop_le_1"] = config.case_bonuses.pep_tier1_hop_le_1

    weights = config.weights
    raw_composite = (
        weights.w1_subject * subject_entity_score
        + weights.w2_max_contribution * max_contribution
        + weights.w3_top3_mean * top3_mean_contribution
        + weights.w4_structure * structure_score
        + sum(case_bonuses_applied.values())
    )
    composite_score = min(100.0, raw_composite)

    if composite_score >= config.bands.sar_min:
        band: Decision = "SAR"
    elif composite_score >= config.bands.edd_min:
        band = "EDD"
    else:
        band = "Dismiss"
    # Note: the compliance guardrail (sanctions/PEP-tier1 hop<=1 forces at least EDD)
    # is intentionally NOT applied here — it's applied once, uniformly across both
    # the LLM and fallback paths, by ai_risk_assessment.apply_compliance_guardrail.

    breakdown = ScoreBreakdown(
        case_id=case.case_id,
        config_version=config.config_version,
        entity_breakdowns=entity_breakdowns,
        structure_breakdown=structure_breakdown,
        subject_entity_score=subject_entity_score,
        max_contribution=max_contribution,
        top3_mean_contribution=top3_mean_contribution,
        structure_score=structure_score,
        weights_applied=weights.model_dump(),
        case_bonuses_applied=case_bonuses_applied,
        composite_score=composite_score,
        band=band,
        computed_at=now,
    )
    return breakdown
