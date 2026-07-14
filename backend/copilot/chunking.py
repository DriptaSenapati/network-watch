"""Builds retrievable text chunks from a case's already-persisted data, for the
copilot's RAG retrieval step (see retrieval.py). Each chunk is one small,
self-contained fact — one node, one edge, one pattern, one alert, etc. — rather
than the whole case bundled into a single blob, so retrieval can hand the answer
step only the chunks relevant to the investigator's actual question instead of
every fact about the case every time.

Reads only already-persisted collections via backend.datastore.repository, same
rule as the rest of copilot/ — never re-enters pipeline_graph or recomputes
anything.
"""
from __future__ import annotations

import hashlib
from dataclasses import dataclass

from backend.datastore import repository


@dataclass(frozen=True)
class Chunk:
    chunk_id: str
    # case / summary / recommendation / evidence / alert / pattern / node / edge / sar
    section: str
    text: str


def corpus_fingerprint(chunks: list[Chunk]) -> str:
    """Content fingerprint of an ordered chunk set. Changes automatically the
    moment a case's underlying data changes (a pipeline re-run adds/removes/edits
    chunks), so anything comparing against it — retrieval.py's persisted-vector
    staleness check, copilot/indexing.py's stored fingerprint — invalidates itself
    with no explicit cache-busting step required."""
    digest = hashlib.sha256()
    for c in chunks:
        digest.update(c.chunk_id.encode("utf-8"))
        digest.update(b"\0")
        digest.update(c.text.encode("utf-8"))
        digest.update(b"\0")
    return digest.hexdigest()


# Sections small and central enough to a case's identity that almost every
# question needs them to make sense of the rest — always included regardless of
# retrieval score, same rationale complete_structured() uses for the compliance
# guardrail: a handful of cheap lines that should never be the thing trimmed away.
ALWAYS_INCLUDE_SECTIONS = {"case", "summary", "recommendation"}


def build_case_chunks(case_id: str) -> list[Chunk]:
    case = repository.get_case(case_id)
    if case is None:
        return [Chunk("missing-case", "case", f"No case found with id {case_id}.")]

    customer = repository.get_customer(case.customer_id)
    summary = repository.get_case_network_summary(case_id)
    recommendation = repository.get_ai_recommendation_for_case(case_id)
    alerts = repository.list_alerts_for_case(case_id)
    patterns = repository.list_patterns_for_case(case_id)
    nodes = repository.list_graph_nodes_for_case(case_id)
    edges = repository.list_graph_edges_for_case(case_id)
    sar = repository.get_sar_filing_for_case(case_id)

    chunks: list[Chunk] = []

    chunks.append(
        Chunk(
            "case",
            "case",
            f"Case {case.case_id} ({case.case_reference}), subject: "
            f"{customer.full_name if customer else case.customer_id}. "
            f"Case type: {case.case_type} / {case.case_subtype or 'unspecified subtype'}, "
            f"status: {case.case_status}, priority: {case.case_priority}. "
            f"DRA trigger score: {case.dra_trigger_score} ({case.dra_trigger_score_band}), "
            f"primary driver: {case.dra_primary_driver or 'none recorded'}. "
            f"Assigned investigator: {case.assigned_investigator_id or 'unassigned'}. "
            f"Investigator decision on file: {case.investigator_decision or 'Pending'}.",
        )
    )

    if summary:
        chunks.append(
            Chunk(
                "summary",
                "summary",
                f"Network signals for {case.case_id}: watchlist hits={summary.watchlist_hit_count}, "
                f"circular flow detected={summary.circular_flow_flag}, structuring detected="
                f"{summary.structuring_flag}, pass-through layering detected={summary.pass_through_flag}, "
                f"mule fan-in detected={summary.mule_fan_in_flag}, cross-case link found="
                f"{summary.cross_case_flag}. Graph size: {summary.tier1_node_count} always-visible "
                f"entities, {summary.tier2_supernode_count} collapsed low-materiality groups, "
                f"{summary.prior_case_link_count} prior-case links, {summary.cross_case_link_count} "
                f"cross-case links.",
            )
        )

    if recommendation:
        chunks.append(
            Chunk(
                "recommendation",
                "recommendation",
                f"AI decision for {case.case_id}: {recommendation.decision} "
                f"(confidence {recommendation.confidence:.0%}, AI risk score "
                f"{recommendation.ai_risk_score}/100, overall risk {recommendation.overall_risk_level}). "
                f"Produced by {recommendation.model_used}."
                + (
                    f" Compliance overrides triggered: {', '.join(recommendation.overrides_triggered)}."
                    if recommendation.overrides_triggered
                    else ""
                ),
            )
        )
        chunks.append(
            Chunk(
                "recommendation-summary",
                "recommendation",
                f"Executive summary for {case.case_id}: {recommendation.executive_summary}",
            )
        )
        for i, evidence in enumerate(recommendation.key_evidence):
            chunks.append(Chunk(f"evidence-{i}", "evidence", f"Key evidence: {evidence}"))

    for alert in alerts:
        chunks.append(
            Chunk(
                f"alert-{alert.alert_id}",
                "alert",
                f"Alert {alert.alert_id} ({alert.alert_type or 'untyped'}, rule {alert.rule_id}): "
                f"{alert.alert_narrative or alert.rule_description}. Score {alert.alert_score}, "
                f"dated {alert.transaction_date}, counterparty {alert.counterparty_name} "
                f"({alert.counterparty_country}), amount {alert.transaction_amount} "
                f"{alert.transaction_currency}. Status: {alert.alert_status}.",
            )
        )

    for p in patterns:
        chunks.append(
            Chunk(
                f"pattern-{p.pattern_id}",
                "pattern",
                f"Pattern {p.pattern_id}: {p.pattern_type} (weight {p.pattern_weight}, "
                f"detected by {p.detected_by}{'  , DRA-corroborated' if p.dra_corroborated else ''}). "
                f"{p.description}",
            )
        )

    node_label_by_id = {n.node_id: n.label for n in nodes}
    for n in nodes:
        prior_case_note = (
            f" Prior-case link ({n.linkage_level}) to case {n.prior_case_id}, about "
            f"{node_label_by_id.get(n.linked_entity_node_id, n.linked_entity_node_id)}."
            if n.entity_type == "PRIOR_CASE"
            else ""
        )
        chunks.append(
            Chunk(
                f"node-{n.node_id}",
                "node",
                f"Entity {n.label} ({n.entity_type}, hop {n.hop}"
                f"{', collapsed group of ' + str(n.supernode_member_count) + ' counterparties' if n.is_supernode else ''}"
                f"): watchlist flags={n.watchlist_flags or 'none'}, "
                f"pattern participant={n.pattern_participant}, risky={n.is_risky}"
                f"{', has further risk beyond this node' if n.has_deeper_risk else ''}."
                + (f" AI assessment: {n.llm_risk_level} — {n.llm_rationale}" if n.llm_risk_level else "")
                + prior_case_note,
            )
        )

    for e in edges:
        source_label = node_label_by_id.get(e.source_node_id, e.source_node_id)
        target_label = node_label_by_id.get(e.target_node_id, e.target_node_id)
        chunks.append(
            Chunk(
                f"edge-{e.edge_id}",
                "edge",
                f"Connection {source_label} -> {target_label} ({e.edge_kind}): {e.txn_count} "
                f"transaction(s) totalling ${e.total_amount_usd:,.0f}, between "
                f"{e.first_transaction_date} and {e.last_transaction_date}."
                + (f" AI assessment: {e.llm_risk_level} — {e.llm_rationale}" if e.llm_risk_level else ""),
            )
        )

    if sar:
        chunks.append(
            Chunk(
                "sar",
                "sar",
                f"SAR filing {sar.sar_filing_id} for {case.case_id}: status {sar.filing_status}, "
                f"jurisdiction {sar.jurisdiction}, regulator {sar.regulator}. {sar.narrative}",
            )
        )

    return chunks
