"""AI Risk Decision Engine — the primary SAR/EDD/Dismiss decision, made by an LLM
at temperature 0 given the full CaseDossier (network topology, hop distance,
transfer windows, KYC/PEP/sanctions hits, prior/cross-case history, and the
already-detected patterns). Falls back to the deterministic engine
(`backend/modules/risk_scoring/score.py`) when no OPENAI_API_KEY is configured, so
offline dev and CI stay reproducible — both paths emit the exact same
AIRecommendation shape; nothing downstream needs to know which one ran except via
`model_used`.

A minimal compliance guardrail is applied uniformly after either engine runs: a
sanctions or PEP-tier1 hit at hop<=1 forces at least EDD, never Dismiss — the one
non-negotiable floor kept from the old scoring config's overrides list. Everything
else is the engine's call.

Downstream impact: network_annotation reads risky_entities/risky_edges to loop the
decision back onto the persisted graph; sar_filing (conditional edge) only fires
when decision == "SAR".
"""
from __future__ import annotations

import re
import uuid
from datetime import datetime, timezone
from typing import Optional

from backend.config import ScoringConfig
from backend.llm.client import DEFAULT_MODEL, complete_structured, effective_temperature, get_openai_client
from backend.models.base import Case, Customer, Transaction
from backend.models.dossier import CaseDossier
from backend.models.enrichment import CounterpartyEnrichment, SarFiling
from backend.models.graph import GraphNode
from backend.models.pattern import PatternRecord
from backend.models.scoring import (
    AIRecommendation,
    LLMRiskDecision,
    LLMRiskyEdge,
    LLMRiskyEntity,
    LLMSuggestedPattern,
    RiskLevel,
)
from backend.modules.risk_scoring.score import compute_case_score

FALLBACK_MODEL_LABEL = "deterministic-fallback"
FALLBACK_TEMPERATURE = -1.0  # sentinel: "no temperature concept applies"

_SYSTEM_PROMPT = (
    "You are an AML investigator's AI decision engine reviewing a case dossier: the "
    "subject's counterparty network (nodes = entities, edges = transaction/prior-case "
    "links, each with hop distance, tier, KYC/sanctions/PEP/watchlist flags, and "
    "transfer windows), each entity's own individual transaction line items "
    "(narrative text and per-transaction flags), already-detected structural "
    "patterns (circular flow, structuring, pass-through, mule fan-in, cross-case) "
    "with their full participant and transaction detail, and prior/cross-case "
    "history. Decide SAR, EDD, or Dismiss. Ground every claim strictly in the "
    "dossier facts — never invent a detail, name, amount, or date not present in it. "
    "Identify the specific entities and connections (by node_id/edge_id) that are "
    "risky and explain why, citing the concrete signal (hop distance, watchlist "
    "flag, pattern membership, transfer window, prior/cross-case link) that makes "
    "each one so.\n\n"
    "Calibration: weigh isolated signals against corroboration before escalating. "
    "A single transaction that is individually explained by its own narrative and "
    "counterparty type (e.g. a one-off payment from/to a named professional or "
    "regulated entity, with no watchlist hit, no structural pattern, and no "
    "repeated or converging risk signal) is ordinarily Dismiss-worthy on its own — "
    "size or counterparty novelty alone is not sufficient grounds for EDD absent a "
    "concrete reason to doubt the stated explanation. Reserve EDD for a credible "
    "signal that is NOT fully explained (unexplained high-value activity, a "
    "moderate watchlist/PEP hit, or an isolated uncorroborated pattern) and SAR for "
    "clear corroboration — a DRA-corroborated structural pattern, a hard hit "
    "(sanctions or PEP-tier1) at hop<=1, or multiple converging signals.\n\n"
    "Write executive_summary, key_evidence, and every pattern description in plain "
    "investigator-readable English. Never echo a raw dossier field/column name or a "
    "field=value fragment in that prose (e.g. never write threshold_proximity_flag, "
    "pep_flag=true, new_counterparty_flag, high_value_flag) — describe the "
    "underlying fact in words instead (a transaction just below the reporting "
    "threshold, a politically exposed person, a first-time counterparty, a "
    "high-value transaction). Likewise narrate a pattern_type in prose as \"circular "
    "flow\", \"structuring\", \"pass-through layering\", or \"mule fan-in\", never as "
    "the raw CIRCULAR_FLOW/STRUCTURING/PASS_THROUGH/MULE_FAN_IN label. This rule is "
    "about prose only — node_id/edge_id/pattern_type themselves stay exact in the "
    "structured risky_entities/risky_edges/suggested_patterns fields, since those "
    "are used for exact lookups, not read as sentences.\n\n"
    "Prior-case links each carry a case_status. Only a Closed prior case's "
    "investigator_decision is a real, final signal — treat a prior SAR/EDD there as "
    "genuine corroborating history, and a prior Dismiss there as evidence the linked "
    "entity/pattern was already reviewed and cleared. An Open (or Pending) prior "
    "case has no decision yet: its investigator_decision will be absent, and that "
    "absence must NOT be read as either corroboration or clearance — treat it as "
    "unresolved context only (e.g. 'a related case is still under investigation'), "
    "never as a signal in either direction.\n\n"
    "The dossier's own `patterns` array lists structural patterns already caught by "
    "deterministic rule-based detectors. Separately, look at each entity's own "
    "transaction line items and each edge's transfer window yourself: if you spot a "
    "genuine additional multi-transaction pattern that is NOT already present in "
    "that `patterns` array — for example because amounts/dates/counterparties "
    "structurally close a loop even though no rule flagged it — report it in "
    "`suggested_patterns`. When it fits one of the four known categories — "
    "CIRCULAR_FLOW, STRUCTURING, PASS_THROUGH, or MULE_FAN_IN — use that "
    "pattern_type. When you see a genuine, risk-relevant multi-transaction scheme "
    "that fits NONE of those four, report it with pattern_type \"NOVEL\" and coin a "
    "short descriptive UPPER_SNAKE_CASE name for it in `novel_pattern_label` (e.g. "
    "RAPID_FUNNEL_OUT, PEP_PAYMENT_FROM_LAYERED_PROCEEDS). A NOVEL pattern must "
    "meet a high bar: it must be structural, span multiple transactions, and be "
    "grounded strictly in the dossier's amounts, dates, and counterparties — a "
    "single suspicious transaction, a bare watchlist flag, or a restatement of a "
    "pattern already listed (under any type) never qualifies; flag those through "
    "`risky_entities`/`risky_edges` instead. In every case give a description "
    "grounded strictly in the dossier's facts and the node_id of every entity that "
    "participates. "
    "A `CROSS_CASE` entry in the dossier's `patterns` array only means some of "
    "these entities were already seen in another case's network — it is NOT a "
    "structural finding about how money moved in THIS case, so it never counts as "
    "already covering a round-trip/circular flow, structuring, layering, or fan-in "
    "you separately identify, even if it involves the same entities. Only skip "
    "`suggested_patterns` for a pattern type that is itself already listed (e.g. "
    "don't re-report a CIRCULAR_FLOW that's already in the dossier as CIRCULAR_FLOW).\n\n"
    "Mandatory self-check before you finish: re-read your own executive_summary and "
    "key_evidence. If either one describes a round-trip, circular flow, structuring, "
    "layering, fan-in, or any other multi-transaction scheme in prose, that finding "
    "MUST also appear as a matching entry in `suggested_patterns` (unless it's "
    "already in the dossier's own `patterns` array under that same pattern type) — "
    "never describe a structural pattern in prose without also structuring it "
    "there. Leave `suggested_patterns` empty only if no such finding exists "
    "anywhere in your analysis."
)


def run_llm_assessment(dossier: CaseDossier, client, model: str = DEFAULT_MODEL) -> LLMRiskDecision:
    user_prompt = (
        f"Case dossier (JSON):\n{dossier.model_dump_json(indent=2)}\n\n"
        "Produce your decision strictly grounded in this data."
    )
    return complete_structured(client, _SYSTEM_PROMPT, user_prompt, LLMRiskDecision, model=model)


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


def _risk_level_for_contribution(contribution: float, config: ScoringConfig) -> RiskLevel:
    if contribution >= config.bands.sar_min:
        return "High"
    if contribution >= config.bands.edd_min:
        return "Medium"
    return "Low"


def _breakdown_key_evidence(breakdown, patterns: list[PatternRecord]) -> list[str]:
    lines = [
        f"Fallback composite score: {breakdown.composite_score:.2f} (band: {breakdown.band}, config {breakdown.config_version})",
        f"Subject entity score: {breakdown.subject_entity_score:.1f}",
        f"Max counterparty contribution: {breakdown.max_contribution:.1f}",
        f"Top-3 mean counterparty contribution: {breakdown.top3_mean_contribution:.1f}",
        f"Structure score: {breakdown.structure_score:.1f}",
    ]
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


def run_fallback_assessment(
    case: Case,
    dossier: CaseDossier,
    graph_nodes: list[GraphNode],
    enrichment: dict[str, CounterpartyEnrichment],
    patterns: list[PatternRecord],
    transactions: list[Transaction],
    txn_to_entity: dict[str, str],
    prior_cases_by_id: dict[str, Case],
    config: ScoringConfig,
) -> LLMRiskDecision:
    """Translates the deterministic ScoreBreakdown into the exact same shape
    run_llm_assessment would produce — one shared output contract regardless of
    which engine ran."""
    breakdown = compute_case_score(
        case, graph_nodes, enrichment, patterns, transactions, txn_to_entity, prior_cases_by_id, config,
    )
    node_by_entity_id = {n.canonical_entity_id: n for n in graph_nodes if n.canonical_entity_id}
    node_by_node_id = {n.node_id: n for n in graph_nodes}

    risky_entities: list[LLMRiskyEntity] = []
    risky_node_ids: set[str] = set()
    for eb in breakdown.entity_breakdowns:
        if eb.entity_score <= 0:
            continue
        node = node_by_entity_id.get(eb.canonical_entity_id) or node_by_node_id.get(eb.canonical_entity_id)
        if node is None:
            continue
        risky_node_ids.add(node.node_id)
        risky_entities.append(LLMRiskyEntity(
            canonical_entity_id=node.canonical_entity_id,
            node_id=node.node_id,
            risk_level=_risk_level_for_contribution(eb.contribution, config),
            rationale=f"Entity score {eb.entity_score:.1f}, network-adjusted contribution {eb.contribution:.1f} at hop {eb.hop}.",
            contributing_signals=[s.signal for s in eb.signals],
        ))

    risky_edges: list[LLMRiskyEdge] = []
    for edge in dossier.edges:
        if edge.source_node_id in risky_node_ids or edge.target_node_id in risky_node_ids:
            risky_edges.append(LLMRiskyEdge(
                edge_id=edge.edge_id,
                risk_level="High" if edge.edge_kind == "CORRESPONDENT_LEG" else "Medium",
                rationale=f"Connects to a flagged entity ({edge.edge_kind}, {edge.txn_count} txns, ${edge.total_amount_usd:,.0f}).",
            ))

    overall_risk_level: RiskLevel = "High" if breakdown.band == "SAR" else "Medium" if breakdown.band == "EDD" else "Low"
    executive_summary = (
        f"Deterministic fallback recommends {breakdown.band} for case {case.case_id}: "
        f"composite score {breakdown.composite_score:.1f} "
        f"(subject {breakdown.subject_entity_score:.1f}, max contribution {breakdown.max_contribution:.1f}, "
        f"structure {breakdown.structure_score:.1f})."
    )

    return LLMRiskDecision(
        decision=breakdown.band,
        confidence=compute_confidence(breakdown.composite_score, config),
        ai_risk_score=round(min(100.0, breakdown.composite_score)),
        overall_risk_level=overall_risk_level,
        executive_summary=executive_summary,
        key_evidence=_breakdown_key_evidence(breakdown, patterns),
        risky_entities=risky_entities,
        risky_edges=risky_edges,
    )


def apply_compliance_guardrail(recommendation: AIRecommendation, dossier: CaseDossier) -> AIRecommendation:
    """The one non-negotiable floor kept from the old scoring config's overrides:
    a sanctions or PEP-tier1 hit at hop<=1 must never be dismissed outright,
    regardless of which engine (or the LLM's own judgment) produced the decision."""
    hop_le_1_sanctions = any(e.sanctions_flag and e.hop <= 1 for e in dossier.entities)
    hop_le_1_pep_tier1 = any(e.pep_flag and e.pep_tier == 1 and e.hop <= 1 for e in dossier.entities)

    decision = recommendation.decision
    overrides = list(recommendation.overrides_triggered)
    if decision == "Dismiss" and hop_le_1_sanctions:
        decision = "EDD"
        overrides.append("MIN_EDD_SANCTIONS_HOP1")
    if decision == "Dismiss" and hop_le_1_pep_tier1:
        decision = "EDD"
        overrides.append("MIN_EDD_PEP_TIER1_HOP1")

    if decision == recommendation.decision and not overrides:
        return recommendation
    return recommendation.model_copy(update={"decision": decision, "overrides_triggered": overrides})


def _effective_pattern_type(sp: LLMSuggestedPattern) -> str:
    """The pattern_type actually persisted on the PatternRecord. Known categories
    pass through unchanged; for NOVEL, the model's coined `novel_pattern_label` is
    sanitized to UPPER_SNAKE_CASE (falling back to NOVEL_PATTERN if it supplied
    none) so a model-invented name can never leak arbitrary text into a field the
    frontend renders and groups by."""
    if sp.pattern_type != "NOVEL":
        return sp.pattern_type
    label = re.sub(r"[^A-Z0-9]+", "_", (sp.novel_pattern_label or "").upper()).strip("_")
    return label[:48] or "NOVEL_PATTERN"


def materialize_suggested_patterns(
    recommendation: AIRecommendation,
    graph_nodes: list[GraphNode],
    existing_patterns: list[PatternRecord],
    now: Optional[datetime] = None,
) -> list[PatternRecord]:
    """Converts the engine's narratively-identified suggested_patterns (structural
    patterns spotted in the dossier's raw entity/edge detail that the deterministic
    detectors in modules/pattern_detection missed) into real PatternRecord rows,
    tagged detected_by="AI" so the Patterns tab can persist and visually distinguish
    them from rule-detected ones rather than leaving them buried in prose only.

    Code-level backstop, not just a prompt instruction: any suggested pattern whose
    type was already caught by a deterministic rule detector is dropped here even if
    the LLM's own "don't duplicate" instruction fails — the rule-based finding always
    wins, the AI-suggested one is redundant by definition once both agree on the type.
    The check runs on the *effective* type (NOVEL resolved through its sanitized
    label), so mislabeling a known typology as "novel" (e.g. novel_pattern_label
    CIRCULAR_FLOW) can't sneak past it either, and duplicate suggestions within one
    response collapse to the first."""
    now = now or datetime.now(timezone.utc)
    seen_types = {p.pattern_type for p in existing_patterns}
    node_by_id = {n.node_id: n for n in graph_nodes}
    records: list[PatternRecord] = []
    for sp in recommendation.suggested_patterns:
        effective_type = _effective_pattern_type(sp)
        if effective_type in seen_types:
            continue
        seen_types.add(effective_type)
        participant_entity_ids = sorted({
            node_by_id[nid].canonical_entity_id
            for nid in sp.node_ids
            if nid in node_by_id and node_by_id[nid].canonical_entity_id
        })
        records.append(PatternRecord(
            pattern_id=f"PAT-AI-{uuid.uuid4().hex[:12].upper()}",
            case_id=recommendation.case_id,
            pattern_type=effective_type,
            pattern_weight=0.0,  # not fed into the fallback engine's structure-score formula
            participant_canonical_entity_ids=participant_entity_ids,
            participant_node_ids=sp.node_ids,
            transaction_ids=sp.transaction_ids,
            description=sp.description,
            dra_corroborated=sp.dra_corroborated,
            detected_by="AI",
            detected_at=now,
        ))
    return records


def _build_narrative(decision: LLMRiskDecision) -> str:
    lines = [decision.executive_summary, "", "Key evidence:"] + [f"- {e}" for e in decision.key_evidence]
    return "\n".join(lines)


def make_assessment(
    case: Case,
    customer: Customer,
    dossier: CaseDossier,
    graph_nodes: list[GraphNode],
    enrichment: dict[str, CounterpartyEnrichment],
    patterns: list[PatternRecord],
    transactions: list[Transaction],
    txn_to_entity: dict[str, str],
    prior_cases_by_id: dict[str, Case],
    config: ScoringConfig,
    now: Optional[datetime] = None,
) -> AIRecommendation:
    now = now or datetime.now(timezone.utc)
    client = get_openai_client()

    decision: Optional[LLMRiskDecision] = None
    model_used = FALLBACK_MODEL_LABEL
    temperature = FALLBACK_TEMPERATURE
    if client is not None:
        try:
            decision = run_llm_assessment(dossier, client)
            model_used = DEFAULT_MODEL
            temperature = effective_temperature(DEFAULT_MODEL)
        except Exception:
            decision = None

    if decision is None:
        decision = run_fallback_assessment(
            case, dossier, graph_nodes, enrichment, patterns, transactions, txn_to_entity, prior_cases_by_id, config,
        )

    # OpenAI structured outputs forces every field "required" in strict mode
    # regardless of a Python-side default, so a field like `suggested_patterns:
    # list[...] = []` can come back as JSON null (the model's way of saying
    # "nothing to report") rather than an empty array — the SDK does not restore
    # the Python default on reconstruction. Coalesce defensively so downstream
    # code can keep assuming these are always real lists.
    decision.suggested_patterns = decision.suggested_patterns or []
    for risky_entity in decision.risky_entities:
        risky_entity.contributing_signals = risky_entity.contributing_signals or []

    recommendation = AIRecommendation(
        recommendation_id=f"REC-{uuid.uuid4().hex[:12].upper()}",
        case_id=case.case_id,
        decision=decision.decision,
        confidence=decision.confidence,
        ai_risk_score=decision.ai_risk_score,
        overall_risk_level=decision.overall_risk_level,
        executive_summary=decision.executive_summary,
        key_evidence=decision.key_evidence,
        narrative=_build_narrative(decision),
        risky_entities=decision.risky_entities,
        risky_edges=decision.risky_edges,
        suggested_patterns=decision.suggested_patterns,
        model_used=model_used,
        temperature=temperature,
        overrides_triggered=[],
        created_at=now,
    )
    return apply_compliance_guardrail(recommendation, dossier)


def build_sar_filing(
    case: Case,
    dossier: CaseDossier,
    patterns: list[PatternRecord],
    recommendation: AIRecommendation,
    now: Optional[datetime] = None,
) -> SarFiling:
    now = now or datetime.now(timezone.utc)
    supporting_transaction_ids = sorted({tid for p in patterns for tid in p.transaction_ids})
    supporting_entity_ids = sorted(
        {eid for p in patterns for eid in p.participant_canonical_entity_ids}
        | {entity.canonical_entity_id for entity in recommendation.risky_entities if entity.canonical_entity_id}
    )

    narrative = (
        f"Suspicious Activity Report supporting narrative for case {case.case_id}. "
        f"AI risk decision: {recommendation.decision} (confidence {recommendation.confidence:.2f}). "
        f"{recommendation.executive_summary} "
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
