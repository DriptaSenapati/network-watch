"""Network Intelligence Assembly — deterministic, no LLM, no scoring. This module's
entire job is to bundle everything the AI Risk Decision Engine needs into one
structured `CaseDossier`, plus the objective structural facts (`CaseNetworkSummary`)
that don't require any opinion to compute (pattern-type flags, tier counts, link
counts). Every field traces back to a fact already produced by an upstream module —
nothing here judges materiality or risk; that is the decision engine's job.

Every detected pattern is expanded inline with its full participant node detail
(hop, tier, KYC/PEP/sanctions/watchlist) and its individual underlying transactions
(narrative text, amount, date, per-transaction flags) — not just labels/IDs — so the
model never has to cross-reference back into the entities/edges lists to understand
why a pattern is suspicious.

Downstream impact: `backend/modules/ai_risk_assessment/assess.py` (LLM and fallback
paths both consume the same CaseDossier — one shared input contract regardless of
which engine runs). The dossier's full JSON is also what gets written into the audit
trail for this node, so it doubles as the durable "what exactly was shown to the
model" record.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from backend.models.base import Alert, Case, CorrespondentTransaction, Customer, Transaction
from backend.models.canonical_entity import CanonicalEntity
from backend.models.dossier import (
    CaseDossier,
    DossierEdge,
    DossierEntity,
    DossierPattern,
    DossierPriorCaseLink,
    DossierTransaction,
)
from backend.models.enrichment import CounterpartyEnrichment
from backend.models.graph import GraphEdge, GraphNode
from backend.models.pattern import PatternRecord
from backend.models.scoring import CaseNetworkSummary


def _dossier_entity(
    node: GraphNode,
    enrichment: dict[str, CounterpartyEnrichment],
    entities_by_id: dict[str, CanonicalEntity],
    customer: Customer,
    internal_customers: dict[str, Customer],
    node_transactions: list[DossierTransaction],
) -> DossierEntity:
    e = enrichment.get(node.canonical_entity_id) if node.canonical_entity_id else None
    is_hsbc_customer = node.entity_type == "SUBJECT" or bool(e and e.is_hsbc_customer)

    party_type: Optional[str] = None
    if node.entity_type == "SUBJECT":
        party_type = customer.customer_type.upper()
    elif node.canonical_entity_id and node.canonical_entity_id in entities_by_id:
        party_type = entities_by_id[node.canonical_entity_id].entity_type

    customer_risk_rating: Optional[str] = None
    shell_company_flag: Optional[bool] = None
    if node.entity_type == "SUBJECT":
        customer_risk_rating = customer.customer_risk_rating
        shell_company_flag = customer.shell_company_flag
    elif e and e.hsbc_customer_id and e.hsbc_customer_id in internal_customers:
        linked_customer = internal_customers[e.hsbc_customer_id]
        customer_risk_rating = linked_customer.customer_risk_rating
        shell_company_flag = linked_customer.shell_company_flag

    return DossierEntity(
        canonical_entity_id=node.canonical_entity_id,
        node_id=node.node_id,
        label=node.label,
        entity_type=node.entity_type,
        party_type=party_type,
        hop=node.hop,
        visibility_tier=node.visibility_tier,
        is_hsbc_customer=is_hsbc_customer,
        watchlist_flags=node.watchlist_flags,
        sanctions_flag=bool(e and e.sanctions_flag),
        pep_flag=bool(e and e.pep_flag),
        pep_tier=e.pep_tier if e else None,
        adverse_media_severity=e.adverse_media_severity if e else None,
        internal_watchlist_flag=bool(e and e.internal_watchlist_flag),
        fatf_country_flag=e.fatf_country_flag if e else None,
        kyc_status=e.kyc_status if e else None,
        kyc_gap_flag=bool(e and e.kyc_gap_flag),
        customer_risk_rating=customer_risk_rating,
        shell_company_flag=shell_company_flag,
        pattern_participant=node.pattern_participant,
        is_supernode=node.is_supernode,
        supernode_member_count=node.supernode_member_count,
        supernode_aggregate_amount_usd=node.supernode_aggregate_amount_usd,
        transactions=node_transactions,
    )


def _dossier_edge(edge: GraphEdge) -> DossierEdge:
    return DossierEdge(
        edge_id=edge.edge_id,
        source_node_id=edge.source_node_id,
        target_node_id=edge.target_node_id,
        edge_kind=edge.edge_kind,
        txn_count=edge.txn_count,
        total_amount_usd=edge.total_amount_usd,
        first_transaction_date=edge.first_transaction_date,
        last_transaction_date=edge.last_transaction_date,
    )


def _dossier_transaction_from_txn(t: Transaction) -> DossierTransaction:
    return DossierTransaction(
        transaction_id=t.transaction_id,
        leg_kind="TRANSACTION",
        transaction_date=t.transaction_date,
        amount_usd=t.amount_usd,
        currency=t.transaction_currency,
        debit_credit_indicator=t.debit_credit_indicator,
        counterparty_name=t.cpy_name,
        narrative=t.transaction_narrative,
        swift_message_type=t.swift_message_type,
        payment_route=t.payment_route,
        high_value_flag=t.high_value_flag,
        round_number_flag=t.round_number_flag,
        threshold_proximity_flag=t.threshold_proximity_flag,
        cash_transaction_flag=t.cash_transaction_flag,
        new_counterparty_flag=t.new_counterparty_flag,
        unusual_channel_flag=t.unusual_channel_flag,
        unusual_time_flag=t.unusual_time_flag,
        high_risk_country_flag=t.high_risk_country_flag,
        fatf_greylist_country_flag=t.fatf_greylist_country_flag,
        fatf_blacklist_country_flag=t.fatf_blacklist_country_flag,
    )


def _dossier_transaction_from_leg(leg: CorrespondentTransaction) -> DossierTransaction:
    return DossierTransaction(
        transaction_id=leg.correspondent_txn_id,
        leg_kind="CORRESPONDENT_LEG",
        transaction_date=leg.transaction_date,
        amount_usd=leg.amount_usd,
        currency=leg.transaction_currency,
        debit_credit_indicator=None,
        counterparty_name=f"{leg.originator_name} -> {leg.beneficiary_name}",
        narrative=leg.transaction_narrative,
        swift_message_type=leg.swift_message_type,
    )


def _node_transactions_by_node_id(
    graph_edges: list[GraphEdge],
    nodes_by_id: dict[str, GraphNode],
    txn_by_id: dict[str, Transaction],
    leg_by_id: dict[str, CorrespondentTransaction],
) -> dict[str, list[DossierTransaction]]:
    """Every individually-visible node's own transaction line items, sourced from
    whichever edges touch it. Supernode-bound edges are excluded on both ends —
    the whole point of supernode collapsing is that routine noise isn't enumerated
    line-by-line (including on the subject, which otherwise touches every edge)."""
    result: dict[str, list[DossierTransaction]] = {}
    for edge in graph_edges:
        source = nodes_by_id.get(edge.source_node_id)
        target = nodes_by_id.get(edge.target_node_id)
        if (source and source.is_supernode) or (target and target.is_supernode):
            continue
        txns = [_dossier_transaction_from_txn(txn_by_id[tid]) for tid in edge.transaction_ids if tid in txn_by_id]
        txns += [_dossier_transaction_from_leg(leg_by_id[cid]) for cid in edge.correspondent_txn_ids if cid in leg_by_id]
        if not txns:
            continue
        for node_id in (edge.source_node_id, edge.target_node_id):
            result.setdefault(node_id, []).extend(txns)
    return result


def _dossier_prior_case_link(
    node: GraphNode, case: Case, prior_cases_by_id: dict[str, Case], nodes_by_id: dict[str, GraphNode],
) -> Optional[DossierPriorCaseLink]:
    prior = prior_cases_by_id.get(node.prior_case_id or "")
    if prior is None:
        return None
    reference_date = prior.case_close_date or prior.case_open_date
    months_old = (case.dra_trigger_date - reference_date).days / 30.44
    shared_entity_label = None
    if node.linkage_level == "network" and node.linked_entity_node_id:
        linked_node = nodes_by_id.get(node.linked_entity_node_id)
        shared_entity_label = linked_node.label if linked_node else None
    # A still-open prior case has no final disposition — never surface a decision
    # for it even if the data happens to carry a stray value; only a genuinely
    # Closed prior case's investigator_decision is a real, final signal.
    investigator_decision = prior.investigator_decision if prior.case_status == "Closed" else None
    return DossierPriorCaseLink(
        case_id=prior.case_id,
        case_reference=prior.case_reference,
        linkage_level=node.linkage_level or "subject",
        shared_entity_label=shared_entity_label,
        linked_node_id=node.linked_entity_node_id,
        case_status=prior.case_status,
        investigator_decision=investigator_decision,
        months_old=round(months_old, 1),
    )


def _dossier_pattern(
    pattern: PatternRecord,
    dossier_entity_by_node_id: dict[str, DossierEntity],
    node_by_entity_id: dict[str, GraphNode],
    txn_by_id: dict[str, Transaction],
    leg_by_id: dict[str, CorrespondentTransaction],
) -> DossierPattern:
    participant_node_ids = {
        node_by_entity_id[eid].node_id for eid in pattern.participant_canonical_entity_ids if eid in node_by_entity_id
    } | set(pattern.participant_node_ids)
    participants = [dossier_entity_by_node_id[nid] for nid in participant_node_ids if nid in dossier_entity_by_node_id]

    transactions = [
        _dossier_transaction_from_txn(txn_by_id[tid]) for tid in pattern.transaction_ids if tid in txn_by_id
    ] + [
        _dossier_transaction_from_leg(leg_by_id[cid]) for cid in pattern.correspondent_txn_ids if cid in leg_by_id
    ]

    return DossierPattern(
        pattern_id=pattern.pattern_id,
        pattern_type=pattern.pattern_type,
        pattern_weight=pattern.pattern_weight,
        description=pattern.description,
        dra_corroborated=pattern.dra_corroborated,
        participants=participants,
        transactions=transactions,
    )


def assemble_dossier(
    case: Case,
    customer: Customer,
    graph_nodes: list[GraphNode],
    graph_edges: list[GraphEdge],
    enrichment: dict[str, CounterpartyEnrichment],
    entities: list[CanonicalEntity],
    internal_customers: dict[str, Customer],
    patterns: list[PatternRecord],
    prior_cases_by_id: dict[str, Case],
    alerts: list[Alert],
    transactions: list[Transaction],
    correspondent_legs: list[CorrespondentTransaction],
) -> CaseDossier:
    nodes_by_id = {n.node_id: n for n in graph_nodes}
    entities_by_id = {e.canonical_entity_id: e for e in entities}
    entity_nodes = [n for n in graph_nodes if n.entity_type != "PRIOR_CASE"]
    prior_case_nodes = [n for n in graph_nodes if n.entity_type == "PRIOR_CASE"]
    node_by_entity_id = {n.canonical_entity_id: n for n in graph_nodes if n.canonical_entity_id}
    txn_by_id = {t.transaction_id: t for t in transactions}
    leg_by_id = {leg.correspondent_txn_id: leg for leg in correspondent_legs}
    node_transactions_by_node_id = _node_transactions_by_node_id(graph_edges, nodes_by_id, txn_by_id, leg_by_id)

    dossier_entities = [
        _dossier_entity(
            n, enrichment, entities_by_id, customer, internal_customers,
            node_transactions_by_node_id.get(n.node_id, []),
        )
        for n in entity_nodes
    ]
    dossier_entity_by_node_id = {de.node_id: de for de in dossier_entities}

    prior_case_links = [
        link for link in (
            _dossier_prior_case_link(n, case, prior_cases_by_id, nodes_by_id) for n in prior_case_nodes
        )
        if link is not None
    ]

    watchlist_hit_count = sum(
        1 for e in enrichment.values() if e.sanctions_flag or e.pep_flag or e.internal_watchlist_flag
    )

    return CaseDossier(
        case_id=case.case_id,
        subject_label=customer.full_name,
        dra_trigger_score=case.dra_trigger_score,
        dra_trigger_score_band=case.dra_trigger_score_band,
        dra_primary_driver=case.dra_primary_driver,
        total_alerts=case.total_alerts,
        alert_narratives=[
            f"{a.alert_type or 'Unspecified alert type'} ({a.rule_id}): "
            f"{a.alert_narrative or a.rule_description or 'no narrative on file'}"
            for a in alerts
        ],
        entities=dossier_entities,
        edges=[_dossier_edge(e) for e in graph_edges],
        patterns=[
            _dossier_pattern(p, dossier_entity_by_node_id, node_by_entity_id, txn_by_id, leg_by_id) for p in patterns
        ],
        prior_case_links=prior_case_links,
        watchlist_hit_count=watchlist_hit_count,
        tier1_node_count=sum(1 for n in entity_nodes if n.visibility_tier == 1),
        tier2_supernode_count=sum(1 for n in entity_nodes if n.is_supernode),
    )


def build_network_summary(
    case: Case, graph_nodes: list[GraphNode], patterns: list[PatternRecord], now: Optional[datetime] = None,
) -> CaseNetworkSummary:
    """Objective structural facts only — no score, no band, no opinion. Decision now
    lives solely on AIRecommendation.decision (whichever engine produced it)."""
    now = now or datetime.now(timezone.utc)
    entity_nodes = [n for n in graph_nodes if n.entity_type != "PRIOR_CASE"]
    prior_case_nodes = [n for n in graph_nodes if n.entity_type == "PRIOR_CASE"]
    pattern_types = {p.pattern_type for p in patterns}
    return CaseNetworkSummary(
        case_id=case.case_id,
        watchlist_hit_count=sum(1 for n in entity_nodes if n.watchlist_flags),
        circular_flow_flag="CIRCULAR_FLOW" in pattern_types,
        structuring_flag="STRUCTURING" in pattern_types,
        pass_through_flag="PASS_THROUGH" in pattern_types,
        mule_fan_in_flag="MULE_FAN_IN" in pattern_types,
        cross_case_flag="CROSS_CASE" in pattern_types,
        tier1_node_count=sum(1 for n in entity_nodes if n.visibility_tier == 1),
        tier2_supernode_count=sum(1 for n in entity_nodes if n.is_supernode),
        prior_case_link_count=len(prior_case_nodes),
        cross_case_link_count=sum(1 for n in prior_case_nodes if n.linkage_level == "network"),
        computed_at=now,
    )
