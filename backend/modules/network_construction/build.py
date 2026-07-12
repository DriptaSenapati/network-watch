"""Network Construction — builds the case graph (nodes + edges).

Hop 1 = direct counterparties of the subject (from this case's windowed
transactions). Hop 2 = for each hop-1 entity that qualifies for selective
expansion — (a) watchlist flag, (b) preliminary entity score >= hop2_expansion_
threshold, (c) pattern participant, (d) explicit investigator request — any other
HSBC-visible transaction involving that entity elsewhere in the bank. Criterion (b)
needs a risk_score before Risk Scoring has run; `preliminary_entity_score` mirrors
Risk Scoring's Level-1 formula using only enrichment + pattern data (no hop-decay or
network-adjustment, since those require the graph this function is still building).

Visibility tiers: Tier 1 (always visible) = subject, counterparties of alerted
transactions, any watchlist-flagged entity, any pattern participant. Tier 2
(collapsed) = the remainder, further split into one "routine low-value" supernode
(collapsing counterparties with >= supernode_min_txn_count transactions — recurring
small merchants that would otherwise clutter the graph) and individually-visible
Tier-2 nodes for the rest (low-frequency counterparties don't create clutter worth
collapsing). member_count / aggregate_amount_usd on the supernode reflect collapsed
*transactions*, matching CLAUDE.md's C010 acceptance criterion phrasing.

Parallel edges between the same node pair aggregate into one edge (txn_count,
total_amount_usd, transaction_ids). Cycles are not deduped away — a traversal
landing back on the subject keeps every edge; Pattern Detection already found the
cycle itself.

Prior-case linkage (12-month lookback, config-driven): subject-level uses real prior
Case rows for this customer when they exist in `cases`. When none exist but the
case's own denormalized `customer_lifetime_sars`/`previous_case_id` fields indicate
real prior history this trimmed dataset doesn't carry as a full row, a neutral
mid-window recency assumption is used (rather than discarding a deliberately-seeded
signal, or guessing the most generous reading). Network-level linkage (shared
canonical_entity_id in another case's already-built network) is supported but will
be empty whenever no other case's graph references the same entity.

Downstream impact: Risk Scoring reads graph_nodes/graph_edges for hop distance,
tier, and watchlist flags, and reads each PRIOR_CASE node's precomputed
`risk_score` (the contribution_points from the linkage formula) directly.
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, timezone
from typing import Optional

from backend.config import ScoringConfig
from backend.models.base import Alert, Case, CorrespondentTransaction, Customer, Transaction
from backend.models.canonical_entity import CanonicalEntity
from backend.models.enrichment import CounterpartyEnrichment
from backend.models.graph import GraphEdge, GraphNode
from backend.models.pattern import PatternRecord

_DECISION_TO_DISPOSITION = {
    "SAR": "SAR_FILED",
    "EDD": "ESCALATED",
    "Dismiss": "DISMISSED",
}


def preliminary_entity_score(
    entity_id: str,
    enrichment: dict[str, CounterpartyEnrichment],
    pattern_participant_ids: set[str],
    config: ScoringConfig,
) -> float:
    e = enrichment.get(entity_id)
    total = 0.0
    if e is not None:
        if e.sanctions_flag:
            return config.entity_signals.sanctions_floor
        if e.pep_flag:
            total += config.entity_signals.pep_tier1 if e.pep_tier == 1 else (
                config.entity_signals.pep_tier2 if e.pep_tier == 2 else 0.0
            )
        if e.internal_watchlist_flag:
            total += config.entity_signals.internal_watchlist
        if e.adverse_media_flag:
            severity = e.adverse_media_severity or "medium"
            total += getattr(config.entity_signals.adverse_media, severity, config.entity_signals.adverse_media.medium)
        if e.fatf_country_flag == "grey":
            total += config.entity_signals.fatf_grey
        elif e.fatf_country_flag == "black":
            total += config.entity_signals.fatf_black
        if e.kyc_gap_flag:
            total += config.entity_signals.kyc_gap
    if entity_id in pattern_participant_ids:
        total += config.entity_signals.pattern_participant
    return min(100.0, total)


def _is_watchlisted(e: Optional[CounterpartyEnrichment]) -> bool:
    return bool(e and (e.sanctions_flag or e.pep_flag or e.internal_watchlist_flag))


def _group_by_entity(transactions: list[Transaction], txn_to_entity: dict[str, str]) -> dict[str, list[Transaction]]:
    grouped: dict[str, list[Transaction]] = {}
    for t in transactions:
        eid = txn_to_entity.get(t.transaction_id)
        if eid:
            grouped.setdefault(eid, []).append(t)
    return grouped


def _aggregate_edge(
    edge_id: str, case_id: str, source_node_id: str, target_node_id: str,
    txns: list[Transaction], now: datetime,
) -> GraphEdge:
    return GraphEdge(
        edge_id=edge_id,
        case_id=case_id,
        source_node_id=source_node_id,
        target_node_id=target_node_id,
        edge_kind="TRANSACTION",
        txn_count=len(txns),
        total_amount_usd=sum(t.amount_usd for t in txns),
        transaction_ids=[t.transaction_id for t in txns],
        created_at=now,
    )


def _disposition_weight(investigator_decision: Optional[str], config: ScoringConfig) -> float:
    key = _DECISION_TO_DISPOSITION.get(investigator_decision or "", None)
    if key is None:
        return 0.0
    return getattr(config.entity_signals.disposition_weights, key)


def compute_prior_case_contribution(months_old: float, disposition_weight: float, config: ScoringConfig) -> float:
    months_old = max(0.0, min(12.0, months_old))
    decay = 1 - 0.75 * (months_old / 12.0)
    return config.entity_signals.prior_case_base * disposition_weight * decay


def _watchlist_flags_for(e_enrichment: Optional[CounterpartyEnrichment]) -> list[str]:
    flags: list[str] = []
    if e_enrichment:
        if e_enrichment.sanctions_flag:
            flags.append("SANCTIONS")
        if e_enrichment.pep_flag:
            flags.append(f"PEP_TIER{e_enrichment.pep_tier}")
        if e_enrichment.internal_watchlist_flag:
            flags.append("INTERNAL_WATCHLIST")
    return flags


def _get_or_create_entity_node(
    eid: str,
    case_id: str,
    default_hop: int,
    entities_by_id: dict[str, CanonicalEntity],
    enrichment: dict[str, CounterpartyEnrichment],
    pattern_participant_ids: set[str],
    nodes: list[GraphNode],
    nodes_by_entity_id: dict[str, GraphNode],
    now: datetime,
) -> GraphNode:
    """Reuses any node already registered for this canonical_entity_id (at whatever
    hop it's already at) — this is what makes a correspondent-revealed party collapse
    onto its existing hop-1 node instead of duplicating it. Only creates a new node
    when the entity has no node anywhere in the graph yet."""
    existing = nodes_by_entity_id.get(eid)
    if existing is not None:
        return existing
    entity = entities_by_id.get(eid)
    node = GraphNode(
        node_id=f"NODE-{case_id}-{eid}", case_id=case_id, entity_type="COUNTERPARTY",
        canonical_entity_id=eid, label=entity.canonical_name if entity else eid,
        hop=default_hop, visibility_tier=1, is_supernode=False,
        watchlist_flags=_watchlist_flags_for(enrichment.get(eid)),
        pattern_participant=eid in pattern_participant_ids, created_at=now,
    )
    nodes.append(node)
    nodes_by_entity_id[eid] = node
    return node


def add_correspondent_legs(
    case_id: str,
    transactions: list[Transaction],
    correspondent_legs: list[CorrespondentTransaction],
    correspondent_party_to_entity: dict[str, str],
    entities_by_id: dict[str, CanonicalEntity],
    enrichment: dict[str, CounterpartyEnrichment],
    pattern_participant_ids: set[str],
    nodes: list[GraphNode],
    nodes_by_entity_id: dict[str, GraphNode],
    now: datetime,
) -> list[GraphEdge]:
    """For every transaction flagged has_correspondent_leg, add one CORRESPONDENT_LEG
    edge revealing the true originator->beneficiary flow of its correspondent/cover
    leg — a party HSBC would not otherwise see as an ordinary transaction counterparty.
    Both endpoints reuse an existing node for that canonical_entity_id wherever
    possible (see _get_or_create_entity_node); a genuinely new party gets hop =
    originator's hop + 1, since it's only reachable via an indirect channel.
    """
    edges: list[GraphEdge] = []
    flagged_txn_ids = {t.transaction_id for t in transactions if t.has_correspondent_leg}
    for leg in correspondent_legs:
        if leg.source_transaction_id not in flagged_txn_ids:
            continue
        origin_eid = correspondent_party_to_entity.get(f"{leg.correspondent_txn_id}:ORIGINATOR")
        benef_eid = correspondent_party_to_entity.get(f"{leg.correspondent_txn_id}:BENEFICIARY")
        if not origin_eid or not benef_eid:
            continue  # entity consolidation couldn't resolve one side — skip rather than guess

        origin_node = _get_or_create_entity_node(
            origin_eid, case_id, 1, entities_by_id, enrichment, pattern_participant_ids, nodes, nodes_by_entity_id, now,
        )
        benef_node = _get_or_create_entity_node(
            benef_eid, case_id, origin_node.hop + 1, entities_by_id, enrichment, pattern_participant_ids,
            nodes, nodes_by_entity_id, now,
        )
        edges.append(GraphEdge(
            edge_id=f"EDGE-{case_id}-{leg.correspondent_txn_id}",
            case_id=case_id, source_node_id=origin_node.node_id, target_node_id=benef_node.node_id,
            edge_kind="CORRESPONDENT_LEG", txn_count=0, total_amount_usd=leg.amount_usd,
            correspondent_txn_ids=[leg.correspondent_txn_id], created_at=now,
        ))
    return edges


def build_prior_case_links(
    case: Case,
    subject_node_id: str,
    subject_prior_case_rows: list[Case],
    network_level_links: list[tuple[Case, str]],  # (prior_case, shared canonical_entity_id)
    config: ScoringConfig,
    now: datetime,
) -> tuple[list[GraphNode], list[GraphEdge], dict[str, float]]:
    """Returns (nodes, edges, contribution_by_target) where target is either the
    subject_node_id (subject-level links) or a hop-1 entity's node_id (network-level)."""
    nodes: list[GraphNode] = []
    edges: list[GraphEdge] = []
    contribution_by_target: dict[str, float] = {}

    def _add(prior_case_id: str, label: str, points: float, target_node_id: str) -> None:
        node_id = f"NODE-{case.case_id}-PRIOR-{prior_case_id}"
        nodes.append(GraphNode(
            node_id=node_id, case_id=case.case_id, entity_type="PRIOR_CASE",
            canonical_entity_id=None, prior_case_id=prior_case_id, label=label,
            hop=1, visibility_tier=1, is_supernode=False, risk_score=points, created_at=now,
        ))
        edges.append(GraphEdge(
            edge_id=f"EDGE-{case.case_id}-{target_node_id}-{prior_case_id}",
            case_id=case.case_id, source_node_id=target_node_id, target_node_id=node_id,
            edge_kind="PRIOR_CASE_LINK", created_at=now,
        ))
        contribution_by_target[target_node_id] = contribution_by_target.get(target_node_id, 0.0) + points

    if subject_prior_case_rows:
        for pc in subject_prior_case_rows:
            reference_date = pc.case_close_date or pc.case_open_date
            months_old = (case.dra_trigger_date - reference_date).days / 30.44
            points = compute_prior_case_contribution(months_old, _disposition_weight(pc.investigator_decision, config), config)
            _add(pc.case_id, f"{pc.case_reference} ({pc.investigator_decision})", points, subject_node_id)
    elif case.customer_lifetime_sars and case.customer_lifetime_sars > 0 and case.previous_case_id:
        # Fallback: the case's own denormalized lifetime summary indicates real prior
        # history not present as a full row in this trimmed dataset. Exact recency is
        # unknown, so a neutral mid-window estimate (6 of 12 months) is used.
        points = compute_prior_case_contribution(6.0, config.entity_signals.disposition_weights.SAR_FILED, config)
        _add(
            case.previous_case_id,
            f"{case.previous_case_id} (prior SAR on file — exact recency not in seed data)",
            points, subject_node_id,
        )

    for prior_case, shared_entity_node_id in network_level_links:
        reference_date = prior_case.case_close_date or prior_case.case_open_date
        months_old = (case.dra_trigger_date - reference_date).days / 30.44
        points = compute_prior_case_contribution(months_old, _disposition_weight(prior_case.investigator_decision, config), config)
        _add(prior_case.case_id, f"{prior_case.case_reference} ({prior_case.investigator_decision})", points, shared_entity_node_id)

    return nodes, edges, contribution_by_target


def build_network(
    case: Case,
    customer: Customer,
    transactions: list[Transaction],
    entities: list[CanonicalEntity],
    txn_to_entity: dict[str, str],
    enrichment: dict[str, CounterpartyEnrichment],
    patterns: list[PatternRecord],
    alerts: list[Alert],
    config: ScoringConfig,
    hop2_transactions_by_entity: Optional[dict[str, list[Transaction]]] = None,
    hop2_other_customers: Optional[dict[str, Customer]] = None,
    subject_prior_case_rows: Optional[list[Case]] = None,
    network_level_prior_links: Optional[list[tuple[Case, str]]] = None,
    expand_entity_ids: Optional[set[str]] = None,
    correspondent_legs: Optional[list[CorrespondentTransaction]] = None,
    correspondent_party_to_entity: Optional[dict[str, str]] = None,
    now: Optional[datetime] = None,
) -> tuple[list[GraphNode], list[GraphEdge]]:
    now = now or datetime.now(timezone.utc)
    hop2_transactions_by_entity = hop2_transactions_by_entity or {}
    hop2_other_customers = hop2_other_customers or {}
    subject_prior_case_rows = subject_prior_case_rows or []
    network_level_prior_links = network_level_prior_links or []
    expand_entity_ids = expand_entity_ids or set()
    correspondent_legs = correspondent_legs or []
    correspondent_party_to_entity = correspondent_party_to_entity or {}

    entities_by_id = {e.canonical_entity_id: e for e in entities}
    alerted_txn_ids = {a.transaction_id for a in alerts}
    pattern_participant_ids = {eid for p in patterns for eid in p.participant_canonical_entity_ids}
    hop1_txns_by_entity = _group_by_entity(transactions, txn_to_entity)

    nodes: list[GraphNode] = []
    edges: list[GraphEdge] = []
    # canonical_entity_id -> its node, for every entity that gets an individual node
    # (tier-1 or tier-2-individual, never a supernode-collapsed one) — lets
    # add_correspondent_legs reuse an existing node instead of duplicating it.
    nodes_by_entity_id: dict[str, GraphNode] = {}

    subject_node_id = f"NODE-{case.case_id}-SUBJECT"
    nodes.append(GraphNode(
        node_id=subject_node_id, case_id=case.case_id, entity_type="SUBJECT",
        canonical_entity_id=None, label=customer.full_name, hop=0, visibility_tier=1,
        is_supernode=False, pattern_participant=bool(pattern_participant_ids), created_at=now,
    ))

    supernode_txns: list[Transaction] = []
    for eid, entity_txns in hop1_txns_by_entity.items():
        entity = entities_by_id.get(eid)
        if entity is None:
            continue
        e_enrichment = enrichment.get(eid)
        is_watchlisted = _is_watchlisted(e_enrichment)
        is_alerted = any(t.transaction_id in alerted_txn_ids for t in entity_txns)
        is_pattern_participant = eid in pattern_participant_ids
        is_tier1 = is_alerted or is_watchlisted or is_pattern_participant

        node_id = f"NODE-{case.case_id}-{eid}"
        entity_node_watchlist_flags = []
        if e_enrichment:
            if e_enrichment.sanctions_flag:
                entity_node_watchlist_flags.append("SANCTIONS")
            if e_enrichment.pep_flag:
                entity_node_watchlist_flags.append(f"PEP_TIER{e_enrichment.pep_tier}")
            if e_enrichment.internal_watchlist_flag:
                entity_node_watchlist_flags.append("INTERNAL_WATCHLIST")

        if is_tier1:
            tier1_node = GraphNode(
                node_id=node_id, case_id=case.case_id, entity_type="COUNTERPARTY",
                canonical_entity_id=eid, label=entity.canonical_name, hop=1, visibility_tier=1,
                is_supernode=False, watchlist_flags=entity_node_watchlist_flags,
                pattern_participant=is_pattern_participant, created_at=now,
            )
            nodes.append(tier1_node)
            nodes_by_entity_id[eid] = tier1_node
            edges.append(_aggregate_edge(
                f"EDGE-{case.case_id}-{subject_node_id}-{node_id}", case.case_id,
                subject_node_id, node_id, entity_txns, now,
            ))

            qualifies_hop2 = (
                is_watchlisted
                or preliminary_entity_score(eid, enrichment, pattern_participant_ids, config) >= config.hop2_expansion_threshold
                or is_pattern_participant
                or eid in expand_entity_ids
            )
            if qualifies_hop2:
                for h2_txn in hop2_transactions_by_entity.get(eid, []):
                    if h2_txn.transaction_id in {t.transaction_id for t in entity_txns}:
                        continue  # already part of hop-1
                    other_customer = hop2_other_customers.get(h2_txn.customer_id)
                    other_label = other_customer.full_name if other_customer else h2_txn.customer_id
                    other_node_id = f"NODE-{case.case_id}-HOP2-{h2_txn.customer_id}"
                    if not any(n.node_id == other_node_id for n in nodes):
                        nodes.append(GraphNode(
                            node_id=other_node_id, case_id=case.case_id, entity_type="COUNTERPARTY",
                            canonical_entity_id=None, label=other_label, hop=2, visibility_tier=1,
                            is_supernode=False, created_at=now,
                        ))
                    edges.append(_aggregate_edge(
                        f"EDGE-{case.case_id}-{node_id}-{other_node_id}-{h2_txn.transaction_id}",
                        case.case_id, node_id, other_node_id, [h2_txn], now,
                    ))
        elif len(entity_txns) >= config.supernode_min_txn_count:
            supernode_txns.extend(entity_txns)
        else:
            tier2_node = GraphNode(
                node_id=node_id, case_id=case.case_id, entity_type="COUNTERPARTY",
                canonical_entity_id=eid, label=entity.canonical_name, hop=1, visibility_tier=2,
                is_supernode=False, created_at=now,
            )
            nodes.append(tier2_node)
            nodes_by_entity_id[eid] = tier2_node
            edges.append(_aggregate_edge(
                f"EDGE-{case.case_id}-{subject_node_id}-{node_id}", case.case_id,
                subject_node_id, node_id, entity_txns, now,
            ))

    if supernode_txns:
        supernode_id = f"NODE-{case.case_id}-SUPERNODE-ROUTINE"
        n_entities = len({txn_to_entity[t.transaction_id] for t in supernode_txns})
        nodes.append(GraphNode(
            node_id=supernode_id, case_id=case.case_id, entity_type="SUPERNODE",
            canonical_entity_id=None,
            label=f"+{n_entities} low-risk routine counterparties, ${sum(t.amount_usd for t in supernode_txns):,.0f}",
            hop=1, visibility_tier=2, is_supernode=True,
            supernode_member_count=len(supernode_txns),
            supernode_aggregate_amount_usd=sum(t.amount_usd for t in supernode_txns),
            created_at=now,
        ))
        edges.append(_aggregate_edge(
            f"EDGE-{case.case_id}-{subject_node_id}-{supernode_id}", case.case_id,
            subject_node_id, supernode_id, supernode_txns, now,
        ))

    edges.extend(add_correspondent_legs(
        case.case_id, transactions, correspondent_legs, correspondent_party_to_entity,
        entities_by_id, enrichment, pattern_participant_ids, nodes, nodes_by_entity_id, now,
    ))

    prior_nodes, prior_edges, _ = build_prior_case_links(
        case, subject_node_id, subject_prior_case_rows, network_level_prior_links, config, now,
    )
    nodes.extend(prior_nodes)
    edges.extend(prior_edges)

    return nodes, edges
