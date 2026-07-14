"""Network Construction — builds the case graph (nodes + edges).

Hop 1 = direct counterparties of the subject (from this case's windowed
transactions). Hop 2 = for each hop-1 entity that qualifies for selective
expansion — (a) watchlist flag, (b) preliminary entity score >= hop2_expansion_
threshold, (c) pattern participant, (d) explicit investigator request — any other
HSBC-visible transaction involving that entity elsewhere in the bank. Criterion (b)
needs a risk_score before Risk Scoring has run; `preliminary_entity_score` mirrors
Risk Scoring's Level-1 formula using only enrichment + pattern data (no hop-decay or
network-adjustment, since those require the graph this function is still building).

Hop 3+ (deep expansion): once a hop-2+ node is itself risky (sanctions/PEP/
internal-watchlist — see `GraphNode.is_risky`) or explicitly requested
(`expand_entity_ids`), its own connections keep getting chased outward instead of
stopping dead at hop 2; a non-risky node's branch still stops wherever it was
discovered, exactly as before this existed. See `_expand_deep_network` — bounded by
`max_deep_hop_depth`/`max_deep_expansion_nodes` (config) and the case's own lookback
window. Every node also gets `has_deeper_risk` (`_annotate_deeper_risk`) — true if a
risky node sits anywhere further out along its branch, regardless of depth — so a
client that only renders down to hop 2 by default can surface "there's more risk
past this node, worth expanding" without walking the whole tree itself.

Pattern-participant history expansion (`expand_entity_history`): a node that
participates in a detected pattern (rule- or AI-detected), other than the subject,
gets an extra slice of its OWN history pulled in — the months immediately BEFORE its
earliest transaction already visible in the case's window — and those counterparties
plotted one level further out. This deepens the network around exactly the entities
that matter (a layering intermediary, a mule) without widening the lookback for every
routine counterparty. `build_network` runs it for rule-detected participants; the same
helper is invoked again from `network_annotation` for any additional participants the
AI Risk Decision Engine surfaces (a pattern the deterministic detectors missed). It is
idempotent, so a participant already deepened in construction is a safe no-op on the
second pass.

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

Prior-case linkage (subject-level and network-level, per CLAUDE.md): subject-level
uses real prior Case rows for this customer when they exist in `cases`. When none
exist but the case's own denormalized `customer_lifetime_sars`/`previous_case_id`
fields indicate real prior history this trimmed dataset doesn't carry as a full row,
a placeholder link is still recorded (rather than discarding a deliberately-seeded
signal) with recency left unknown. Network-level linkage — a different case's
subject, linked only because their network shares a canonical_entity_id with this
case's network — is resolved by the caller (see `repository.list_prior_network_links`)
and passed in as `network_level_prior_links`; this module just needs the shared
entity's canonical_entity_id to attribute the link to the right node in *this*
case's own graph via `linked_entity_node_id`, fixing the earlier behavior where
every prior-case link was folded onto the subject regardless of which entity it was
actually about.

PRIOR_CASE nodes carry factual metadata only (case reference, decision, linkage
level, which entity the link is about) — no scoring/decay formula lives here
anymore; that (and any prior-case contribution points) is the fallback engine's
concern (`backend/modules/risk_scoring/score.py`), computed independently from
these same facts when no LLM is available. The AI Risk Decision Engine's dossier
assembly reads these nodes directly and lets the model judge materiality itself.

Downstream impact: the AI Risk Decision Engine's dossier assembly
(`backend/modules/network_intelligence/assemble.py`) reads graph_nodes/graph_edges
for hop distance, tier, watchlist flags, and edge transfer windows directly — this
includes any hop-3+ nodes deep expansion discovered, so a risky chain the old
hop-2 ceiling used to hide from the decision engine entirely is now visible to it
too. `build_network` returns any canonical entities/enrichment records deep
expansion newly created alongside `(nodes, edges)` — the caller
(`pipeline_graph/nodes.py::network_construction_node`) is responsible for
persisting them and merging them into `PipelineState.canonical_entities`/
`enrichment`, the same ownership split `entity_consolidation`/
`counterparty_enrichment` already follow for their own output.
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, timezone
from typing import Callable, Optional

from dateutil.relativedelta import relativedelta

from backend.config import ScoringConfig
from backend.models.base import Alert, Case, CorrespondentTransaction, Customer, Transaction
from backend.models.canonical_entity import CanonicalEntity
from backend.models.enrichment import CounterpartyEnrichment
from backend.models.graph import GraphEdge, GraphNode
from backend.models.pattern import PatternRecord
from backend.modules.counterparty_enrichment.screen import screen_entities
from backend.modules.entity_consolidation.consolidate import _internal_entity_id, resolve_mentions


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


def _customer_is_risky(customer: Optional[Customer]) -> bool:
    """Deep (hop>=2) nodes representing another HSBC customer have no canonical
    entity / enrichment record of their own — their risk is read straight off
    their own Customer row's compliance flags instead."""
    return bool(customer and (customer.sanctions_flag or customer.pep_flag or customer.internal_watchlist_flag))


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
    txn_dates = [t.transaction_date for t in txns]
    return GraphEdge(
        edge_id=edge_id,
        case_id=case_id,
        source_node_id=source_node_id,
        target_node_id=target_node_id,
        edge_kind="TRANSACTION",
        txn_count=len(txns),
        total_amount_usd=sum(t.amount_usd for t in txns),
        transaction_ids=[t.transaction_id for t in txns],
        first_transaction_date=min(txn_dates) if txn_dates else None,
        last_transaction_date=max(txn_dates) if txn_dates else None,
        created_at=now,
    )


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
        pattern_participant=eid in pattern_participant_ids,
        is_risky=_is_watchlisted(enrichment.get(eid)), created_at=now,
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
            correspondent_txn_ids=[leg.correspondent_txn_id],
            first_transaction_date=leg.transaction_date, last_transaction_date=leg.transaction_date,
            created_at=now,
        ))
    return edges


def _prior_case_status_label(pc: Case) -> str:
    """A still-open prior case has no final disposition — never render its
    investigator_decision (even if the data happens to carry a stray value) as
    though it were one; only a genuinely Closed case shows a decision."""
    if pc.case_status == "Closed":
        return pc.investigator_decision or "Closed, no decision on file"
    return pc.case_status


def build_prior_case_links(
    case: Case,
    subject_node_id: str,
    subject_prior_case_rows: list[Case],
    network_level_links: list[tuple[Case, str]],  # (prior_case, shared canonical_entity_id)
    nodes_by_entity_id: dict[str, GraphNode],
    now: datetime,
) -> tuple[list[GraphNode], list[GraphEdge]]:
    """Purely factual — no scoring formula lives here. Each PRIOR_CASE node records
    which of *this* case's own nodes the link is actually about
    (`linked_entity_node_id`): the subject itself for subject-level links, or the
    specific shared counterparty's node for network-level (cross-case) links —
    falling back to the subject only if that counterparty didn't end up with its own
    node (e.g. it was supernode-collapsed).

    Directional by construction: a candidate can only be linked as a *prior* case
    if it opened at or before this case (`case_open_date <= case.case_open_date`).
    Cross-case discovery (`repository.list_prior_network_links`) is symmetric — it
    just matches on shared canonical_entity_id in either direction — so without this
    filter, an older case processed *after* a newer one that shares an entity would
    incorrectly show the newer case as one of its own "prior" cases."""
    nodes: list[GraphNode] = []
    edges: list[GraphEdge] = []

    def _add(prior_case_id: str, label: str, linkage_level: str, target_node_id: str) -> None:
        node_id = f"NODE-{case.case_id}-PRIOR-{prior_case_id}"
        nodes.append(GraphNode(
            node_id=node_id, case_id=case.case_id, entity_type="PRIOR_CASE",
            canonical_entity_id=None, prior_case_id=prior_case_id,
            linkage_level=linkage_level, linked_entity_node_id=target_node_id,
            label=label, hop=1, visibility_tier=1, is_supernode=False, created_at=now,
        ))
        edges.append(GraphEdge(
            edge_id=f"EDGE-{case.case_id}-{target_node_id}-{prior_case_id}",
            case_id=case.case_id, source_node_id=target_node_id, target_node_id=node_id,
            edge_kind="PRIOR_CASE_LINK", created_at=now,
        ))

    if subject_prior_case_rows:
        for pc in subject_prior_case_rows:
            if pc.case_open_date > case.case_open_date:
                continue  # opened after this case — cannot be "prior" history for it
            _add(pc.case_id, f"{pc.case_reference} ({_prior_case_status_label(pc)})", "subject", subject_node_id)
    elif case.customer_lifetime_sars and case.customer_lifetime_sars > 0 and case.previous_case_id:
        # Fallback: the case's own denormalized lifetime summary indicates real prior
        # history not present as a full row in this trimmed dataset. Exact recency is
        # unknown and left for the decision engine to note as such.
        _add(
            case.previous_case_id,
            f"{case.previous_case_id} (prior SAR on file — exact recency not in seed data)",
            "subject", subject_node_id,
        )

    for prior_case, shared_entity_id in network_level_links:
        if prior_case.case_open_date > case.case_open_date:
            continue  # opened after this case — cannot be "prior" history for it
        target_node = nodes_by_entity_id.get(shared_entity_id)
        target_node_id = target_node.node_id if target_node else subject_node_id
        entity_label = target_node.label if target_node else shared_entity_id
        _add(
            prior_case.case_id,
            f"{prior_case.case_reference} ({_prior_case_status_label(prior_case)}) — shared entity: {entity_label}",
            "network", target_node_id,
        )

    return nodes, edges


def _expand_deep_network(
    case_id: str,
    initial_frontier: dict[str, tuple[GraphNode, str]],  # node_id -> (hop2+ node, its customer_id)
    subject_customer_id: str,
    full_entity_registry: list[CanonicalEntity],
    enrichment: dict[str, CounterpartyEnrichment],
    window_start: date,
    window_end: date,
    fetch_customer_transactions: Callable[[str], list[Transaction]],
    fetch_transactions_by_counterparty_name: Callable[[str], list[Transaction]],
    fetch_customer: Callable[[str], Optional[Customer]],
    max_hop_depth: int,
    max_new_nodes: int,
    expand_entity_ids: set[str],
    nodes: list[GraphNode],
    edges: list[GraphEdge],
    nodes_by_entity_id: dict[str, GraphNode],
    now: datetime,
) -> tuple[list[CanonicalEntity], dict[str, CounterpartyEnrichment]]:
    """Beyond hop 2, a branch keeps growing only while it keeps producing risky
    nodes (sanctions/PEP/internal-watchlist) or an investigator explicitly asked for
    it (`expand_entity_ids`) — a non-risky node's branch still stops wherever it was
    discovered, exactly like before this existed.

    Generalizes the existing hop-1->hop-2 technique recursively, alternating two
    lookups: a "customer" node's own transactions reveal its counterparty entities
    (resolved via the same Fellegi-Sunter matching entity_consolidation uses,
    screened via the same counterparty_enrichment logic — both reused here, not
    reimplemented); an "entity" node that turns out to itself be an HSBC customer
    pivots into a customer-mode search of its own transactions; a non-HSBC entity is
    instead searched for bank-wide by name (the same technique the original hop-2
    discovery precompute uses, just scoped to one entity instead of sweeping the
    whole registry).

    Bounded by max_hop_depth and max_new_nodes as hard safety valves (a hub BIC or a
    common counterparty name could otherwise fan out combinatorially), by
    window_start/window_end (every transaction query here stays inside the case's
    own lookback window, same as everywhere else in this pipeline), and by dedup on
    customer_id / canonical_entity_id / node_id — cycle-safe by construction.
    """
    by_id: dict[str, CanonicalEntity] = {e.canonical_entity_id: e for e in full_entity_registry}
    touched_entities: dict[str, CanonicalEntity] = {}
    touched_enrichment: dict[str, CounterpartyEnrichment] = {}
    visited_customer_ids: set[str] = {subject_customer_id}
    pivoted_node_ids: set[str] = set()

    queue: list[tuple[GraphNode, int, str, str]] = []
    for node, customer_id in initial_frontier.values():
        visited_customer_ids.add(customer_id)
        queue.append((node, node.hop, "CUSTOMER", customer_id))

    budget = max_new_nodes

    while queue and budget > 0:
        node, hop, kind, ref_id = queue.pop(0)
        if hop >= max_hop_depth:
            continue
        if not (node.is_risky or node.node_id in expand_entity_ids):
            continue

        if kind == "CUSTOMER":
            raw_txns = fetch_customer_transactions(ref_id)
            windowed = [t for t in raw_txns if window_start <= t.transaction_date <= window_end]
            if not windowed:
                continue

            new_entities, txn_to_new_entity = resolve_mentions(windowed, list(by_id.values()), [], now)
            for e in new_entities:
                by_id[e.canonical_entity_id] = e
                touched_entities[e.canonical_entity_id] = e

            grouped: dict[str, list[Transaction]] = {}
            for t in windowed:
                child_eid = txn_to_new_entity.get(t.transaction_id)
                if child_eid:
                    grouped.setdefault(child_eid, []).append(t)

            unscreened = [
                by_id[child_eid] for child_eid in grouped
                if child_eid not in enrichment and child_eid not in touched_enrichment
            ]
            if unscreened:
                internal_lookup: dict[str, Customer] = {}
                for e in unscreened:
                    if e.is_hsbc_customer and e.hsbc_customer_id:
                        c = fetch_customer(e.hsbc_customer_id)
                        if c is not None:
                            internal_lookup[e.hsbc_customer_id] = c
                fresh = screen_entities(unscreened, grouped, internal_lookup, as_of=window_end, now=now)
                enrichment.update(fresh)
                touched_enrichment.update(fresh)

            for child_eid, txns in grouped.items():
                child_node = nodes_by_entity_id.get(child_eid)
                is_new = child_node is None
                if is_new:
                    if budget <= 0:
                        break
                    entity = by_id[child_eid]
                    child_node = GraphNode(
                        node_id=f"NODE-{case_id}-DEEP-{child_eid}", case_id=case_id, entity_type="COUNTERPARTY",
                        canonical_entity_id=child_eid, label=entity.canonical_name, hop=hop + 1,
                        visibility_tier=1, is_supernode=False,
                        watchlist_flags=_watchlist_flags_for(enrichment.get(child_eid)),
                        is_risky=_is_watchlisted(enrichment.get(child_eid)), created_at=now,
                    )
                    nodes.append(child_node)
                    nodes_by_entity_id[child_eid] = child_node
                    budget -= 1

                edge_id = f"EDGE-{case_id}-{node.node_id}-{child_node.node_id}"
                if not any(e.edge_id == edge_id for e in edges):
                    edges.append(_aggregate_edge(edge_id, case_id, node.node_id, child_node.node_id, txns, now))

                queue.append((child_node, hop + 1, "ENTITY", child_eid))

        else:  # kind == "ENTITY"
            entity = by_id.get(ref_id)
            if entity is None:
                continue

            if entity.is_hsbc_customer and entity.hsbc_customer_id:
                if entity.hsbc_customer_id in visited_customer_ids or node.node_id in pivoted_node_ids:
                    continue
                visited_customer_ids.add(entity.hsbc_customer_id)
                pivoted_node_ids.add(node.node_id)
                queue.append((node, hop, "CUSTOMER", entity.hsbc_customer_id))
                continue

            for variant in entity.raw_name_variants:
                if budget <= 0:
                    break
                for t in fetch_transactions_by_counterparty_name(variant):
                    if budget <= 0:
                        break
                    if not (window_start <= t.transaction_date <= window_end):
                        continue
                    if t.customer_id in visited_customer_ids:
                        continue
                    other_customer = fetch_customer(t.customer_id)
                    if other_customer is None:
                        continue
                    other_node_id = f"NODE-{case_id}-DEEP-CUST-{t.customer_id}"
                    other_node = next((n for n in nodes if n.node_id == other_node_id), None)
                    if other_node is None:
                        other_node = GraphNode(
                            node_id=other_node_id, case_id=case_id, entity_type="COUNTERPARTY",
                            canonical_entity_id=None, label=other_customer.full_name, hop=hop + 1,
                            visibility_tier=1, is_supernode=False,
                            is_risky=_customer_is_risky(other_customer), created_at=now,
                        )
                        nodes.append(other_node)
                        budget -= 1
                    edge_id = f"EDGE-{case_id}-{node.node_id}-{other_node.node_id}-{t.transaction_id}"
                    if not any(e.edge_id == edge_id for e in edges):
                        edges.append(_aggregate_edge(edge_id, case_id, node.node_id, other_node.node_id, [t], now))
                    visited_customer_ids.add(t.customer_id)
                    queue.append((other_node, hop + 1, "CUSTOMER", t.customer_id))

    return list(touched_entities.values()), touched_enrichment


def _annotate_deeper_risk(nodes: list[GraphNode], edges: list[GraphEdge]) -> None:
    """Marks every node that has a risky node somewhere further out along its own
    outward edges (any depth, not just its immediate children) — the "amber blink"
    signal for a frontend that only renders down to hop 2 by default. Walks
    backward from every risky node along TRANSACTION/CORRESPONDENT_LEG edges
    (PRIOR_CASE_LINK is factual metadata, not a traversal path) so it works
    regardless of how deep the risk actually sits, and is cycle-safe by construction
    (a `seen` set per walk, not global, but bounded by the graph's own node count)."""
    reverse_adjacency: dict[str, list[str]] = {}
    for e in edges:
        if e.edge_kind == "PRIOR_CASE_LINK":
            continue
        reverse_adjacency.setdefault(e.target_node_id, []).append(e.source_node_id)

    risky_ids = {n.node_id for n in nodes if n.is_risky}
    has_deeper_risk: set[str] = set()
    for start in risky_ids:
        stack = list(reverse_adjacency.get(start, []))
        seen: set[str] = set()
        while stack:
            ancestor_id = stack.pop()
            if ancestor_id in seen:
                continue
            seen.add(ancestor_id)
            has_deeper_risk.add(ancestor_id)
            stack.extend(reverse_adjacency.get(ancestor_id, []))

    for n in nodes:
        if n.node_id in has_deeper_risk:
            n.has_deeper_risk = True


def expand_entity_history(
    case_id: str,
    trigger_nodes: list[GraphNode],
    subject_customer_id: str,
    subject_node_id: str,
    full_entity_registry: list[CanonicalEntity],
    enrichment: dict[str, CounterpartyEnrichment],
    extra_lookback_months: int,
    window_end: date,
    edges: list[GraphEdge],
    fetch_customer_transactions: Callable[[str], list[Transaction]],
    fetch_transactions_by_counterparty_name: Callable[[str], list[Transaction]],
    fetch_customer: Callable[[str], Optional[Customer]],
    budget: int,
    nodes: list[GraphNode],
    nodes_by_entity_id: dict[str, GraphNode],
    now: datetime,
) -> tuple[list[CanonicalEntity], dict[str, CounterpartyEnrichment]]:
    """Deepens the network around pattern participants specifically. For each trigger
    node (a pattern participant, never the subject), pull that entity's OWN transactions
    over `[earliest - extra_lookback_months, window_end]` — the full current window PLUS
    an extra `extra_lookback_months` of pre-history before the entity's earliest
    transaction already visible in the graph — resolve those counterparties, and plot
    them one level further out (hop = participant hop + 1). Two lookups, mirroring the
    hop-1->hop-2 technique: an entity that is itself an HSBC customer has its own
    transactions read (counterparties resolved via the same Fellegi-Sunter matching,
    screened via the same enrichment logic — both reused, not reimplemented); every
    entity is additionally searched for bank-wide by name to surface other HSBC customers
    who transacted with it.

    The extra pre-history is *additive on top of* the current period, never a
    replacement for it: the window deliberately runs up to `window_end`, not just up to
    the participant's earliest visible transaction. This is what stops us missing a
    participant's own current-period activity — in particular a leg from the participant
    back to the SUBJECT that the dataset only recorded under the participant's own
    customer_id (so it never appeared in the subject's window). Such a leg is wired to
    the existing subject node (`subject_node_id`), never a duplicate one.

    Single level per participant (not recursive), bounded by `budget` (shared with deep
    expansion, so a common name can't fan out). Idempotent by construction — an entity,
    customer, or edge already in the graph is reused/skipped, never duplicated (the
    current-period overlap with hop-1/hop-2 collapses onto the existing nodes/edges via
    edge-id dedup) — so re-triggering a participant already deepened (e.g. a rule
    participant re-hit during AI annotation) is a safe no-op. The subject's own rows are
    still skipped in the bank-wide search: the subject already carries the full window."""
    by_id: dict[str, CanonicalEntity] = {e.canonical_entity_id: e for e in full_entity_registry}
    touched_entities: dict[str, CanonicalEntity] = {}
    touched_enrichment: dict[str, CounterpartyEnrichment] = {}
    subject_entity_id = _internal_entity_id(subject_customer_id)  # a participant->subject leg resolves to this

    # Earliest transaction date already visible per node, from existing dated edges —
    # the anchor the extended (pre-history) window is measured backward from. Edges to
    # EXT- nodes (this helper's own prior output) are excluded so the anchor is always
    # the node's earliest NON-extended transaction: re-calling for an already-deepened
    # participant re-anchors to the same date and hits the edge-id dedup, rather than
    # marching another `extra_lookback_months` deeper into the past each pass.
    earliest_by_node: dict[str, date] = {}
    for e in edges:
        if e.first_transaction_date is None:
            continue
        if "-EXT-" in e.source_node_id or "-EXT-" in e.target_node_id:
            continue
        for endpoint in (e.source_node_id, e.target_node_id):
            cur = earliest_by_node.get(endpoint)
            if cur is None or e.first_transaction_date < cur:
                earliest_by_node[endpoint] = e.first_transaction_date

    for node in trigger_nodes:
        if budget <= 0:
            break
        eid = node.canonical_entity_id
        if not eid or node.hop < 1:
            continue  # subject / prior-case / supernode nodes are never deepened here
        entity = by_id.get(eid)
        if entity is None:
            continue
        earliest = earliest_by_node.get(node.node_id)
        if earliest is None:
            continue  # no dated edge to anchor the extended window on
        ext_start = earliest - relativedelta(months=extra_lookback_months)
        # Runs to window_end, NOT just up to `earliest`: the extra pre-history is
        # additive on top of the participant's current-period activity, which we must
        # not skip (an already-visible current leg simply hits the edge-id dedup below).
        ext_end = window_end
        if ext_end < ext_start:
            continue

        # (1) This entity's OWN outbound history, only if it is itself an HSBC customer.
        if entity.is_hsbc_customer and entity.hsbc_customer_id:
            windowed = [
                t for t in fetch_customer_transactions(entity.hsbc_customer_id)
                if ext_start <= t.transaction_date <= ext_end
            ]
            if windowed:
                new_entities, txn_to_new = resolve_mentions(windowed, list(by_id.values()), [], now)
                for ent in new_entities:
                    by_id[ent.canonical_entity_id] = ent
                    touched_entities[ent.canonical_entity_id] = ent

                grouped: dict[str, list[Transaction]] = {}
                for t in windowed:
                    child_eid = txn_to_new.get(t.transaction_id)
                    if child_eid:
                        grouped.setdefault(child_eid, []).append(t)

                unscreened = [
                    by_id[cid] for cid in grouped
                    if cid not in enrichment and cid not in touched_enrichment
                ]
                if unscreened:
                    internal_lookup: dict[str, Customer] = {}
                    for ent in unscreened:
                        if ent.is_hsbc_customer and ent.hsbc_customer_id:
                            c = fetch_customer(ent.hsbc_customer_id)
                            if c is not None:
                                internal_lookup[ent.hsbc_customer_id] = c
                    fresh = screen_entities(unscreened, grouped, internal_lookup, as_of=ext_end, now=now)
                    enrichment.update(fresh)
                    touched_enrichment.update(fresh)

                for child_eid, txns in grouped.items():
                    if budget <= 0:
                        break
                    if child_eid == subject_entity_id:
                        # A leg from this participant back to the subject, recorded under
                        # the participant (so it never showed up in the subject's own
                        # window). Wire it to the existing subject node — never mint a
                        # duplicate subject — so the flow back to the subject is visible.
                        edge_id = f"EDGE-{case_id}-{node.node_id}-{subject_node_id}-EXT"
                        if not any(x.edge_id == edge_id for x in edges):
                            edges.append(_aggregate_edge(edge_id, case_id, node.node_id, subject_node_id, txns, now))
                        continue
                    child_node = nodes_by_entity_id.get(child_eid)
                    if child_node is None:
                        child_entity = by_id[child_eid]
                        child_node = GraphNode(
                            node_id=f"NODE-{case_id}-EXT-{child_eid}", case_id=case_id,
                            entity_type="COUNTERPARTY", canonical_entity_id=child_eid,
                            label=child_entity.canonical_name, hop=node.hop + 1, visibility_tier=1,
                            is_supernode=False, watchlist_flags=_watchlist_flags_for(enrichment.get(child_eid)),
                            is_risky=_is_watchlisted(enrichment.get(child_eid)), created_at=now,
                        )
                        nodes.append(child_node)
                        nodes_by_entity_id[child_eid] = child_node
                        budget -= 1
                    edge_id = f"EDGE-{case_id}-{node.node_id}-{child_node.node_id}"
                    if not any(x.edge_id == edge_id for x in edges):
                        edges.append(_aggregate_edge(edge_id, case_id, node.node_id, child_node.node_id, txns, now))

        # (2) Bank-wide: other HSBC customers who transacted with this entity in the window.
        seen_ext_customer_ids: set[str] = set()
        for variant in entity.raw_name_variants:
            if budget <= 0:
                break
            for t in fetch_transactions_by_counterparty_name(variant):
                if budget <= 0:
                    break
                if not (ext_start <= t.transaction_date <= ext_end):
                    continue
                if t.customer_id == subject_customer_id:
                    continue  # subject's own history already covered by the 6-month window
                if entity.is_hsbc_customer and t.customer_id == entity.hsbc_customer_id:
                    continue  # this entity's own rows are handled by lookup (1)
                if t.customer_id in seen_ext_customer_ids:
                    continue
                other = fetch_customer(t.customer_id)
                if other is None:
                    continue
                # Reuse a node this customer already has from hop-2 / deep expansion / a
                # prior EXT pass, so a current-window row that hop-2 already plotted
                # collapses onto the same node (and its edge dedups) instead of
                # duplicating the customer.
                existing_ids = {
                    f"NODE-{case_id}-HOP2-{t.customer_id}",
                    f"NODE-{case_id}-DEEP-CUST-{t.customer_id}",
                    f"NODE-{case_id}-EXT-CUST-{t.customer_id}",
                }
                other_node = next((n for n in nodes if n.node_id in existing_ids), None)
                if other_node is None:
                    other_node = GraphNode(
                        node_id=f"NODE-{case_id}-EXT-CUST-{t.customer_id}", case_id=case_id,
                        entity_type="COUNTERPARTY", canonical_entity_id=None, label=other.full_name,
                        hop=node.hop + 1, visibility_tier=1, is_supernode=False,
                        is_risky=_customer_is_risky(other), created_at=now,
                    )
                    nodes.append(other_node)
                    budget -= 1
                seen_ext_customer_ids.add(t.customer_id)
                edge_id = f"EDGE-{case_id}-{node.node_id}-{other_node.node_id}-{t.transaction_id}"
                if not any(x.edge_id == edge_id for x in edges):
                    edges.append(_aggregate_edge(edge_id, case_id, node.node_id, other_node.node_id, [t], now))

    return list(touched_entities.values()), touched_enrichment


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
    window_start: Optional[date] = None,
    window_end: Optional[date] = None,
    full_entity_registry: Optional[list[CanonicalEntity]] = None,
    fetch_customer_transactions: Optional[Callable[[str], list[Transaction]]] = None,
    fetch_transactions_by_counterparty_name: Optional[Callable[[str], list[Transaction]]] = None,
    fetch_customer: Optional[Callable[[str], Optional[Customer]]] = None,
    now: Optional[datetime] = None,
) -> tuple[list[GraphNode], list[GraphEdge], list[CanonicalEntity], dict[str, CounterpartyEnrichment]]:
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
    # hop-2+ node_id -> (node, customer_id) — seeds _expand_deep_network below with
    # exactly the nodes that qualified for hop-2 expansion in the loop that follows.
    deep_expansion_frontier: dict[str, tuple[GraphNode, str]] = {}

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
                pattern_participant=is_pattern_participant, is_risky=is_watchlisted, created_at=now,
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
                    existing_hop2_node = next((n for n in nodes if n.node_id == other_node_id), None)
                    if existing_hop2_node is None:
                        existing_hop2_node = GraphNode(
                            node_id=other_node_id, case_id=case.case_id, entity_type="COUNTERPARTY",
                            canonical_entity_id=None, label=other_label, hop=2, visibility_tier=1,
                            is_supernode=False, is_risky=_customer_is_risky(other_customer), created_at=now,
                        )
                        nodes.append(existing_hop2_node)
                    deep_expansion_frontier[other_node_id] = (existing_hop2_node, h2_txn.customer_id)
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

    new_entities: list[CanonicalEntity] = []
    new_enrichment: dict[str, CounterpartyEnrichment] = {}
    if (
        deep_expansion_frontier and window_start is not None and window_end is not None
        and fetch_customer_transactions is not None and fetch_transactions_by_counterparty_name is not None
        and fetch_customer is not None
    ):
        new_entities, new_enrichment = _expand_deep_network(
            case.case_id, deep_expansion_frontier, customer.customer_id,
            full_entity_registry if full_entity_registry is not None else entities,
            enrichment, window_start, window_end,
            fetch_customer_transactions, fetch_transactions_by_counterparty_name, fetch_customer,
            config.max_deep_hop_depth, config.max_deep_expansion_nodes, expand_entity_ids,
            nodes, edges, nodes_by_entity_id, now,
        )

    # Extended-history expansion for rule-detected pattern participants (never the
    # subject): pull an extra window of each participant's own pre-history and plot it.
    # AI-detected pattern participants get the same treatment later, in network_annotation.
    participant_nodes = [
        n for n in nodes
        if n.canonical_entity_id in pattern_participant_ids
        and n.entity_type != "SUBJECT" and n.hop >= 1
    ]
    if (
        participant_nodes
        and window_end is not None
        and fetch_customer_transactions is not None
        and fetch_transactions_by_counterparty_name is not None
        and fetch_customer is not None
    ):
        ext_entities, ext_enrichment = expand_entity_history(
            case.case_id, participant_nodes, customer.customer_id, subject_node_id,
            full_entity_registry if full_entity_registry is not None else entities,
            enrichment, config.pattern_participant_extra_lookback_months, window_end, edges,
            fetch_customer_transactions, fetch_transactions_by_counterparty_name, fetch_customer,
            config.max_deep_expansion_nodes, nodes, nodes_by_entity_id, now,
        )
        known_new_ids = {e.canonical_entity_id for e in new_entities}
        new_entities.extend(e for e in ext_entities if e.canonical_entity_id not in known_new_ids)
        new_enrichment.update(ext_enrichment)

    _annotate_deeper_risk(nodes, edges)

    prior_nodes, prior_edges = build_prior_case_links(
        case, subject_node_id, subject_prior_case_rows, network_level_prior_links, nodes_by_entity_id, now,
    )
    nodes.extend(prior_nodes)
    edges.extend(prior_edges)

    return nodes, edges, new_entities, new_enrichment
