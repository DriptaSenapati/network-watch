"""One node function per pipeline module. Node functions are thin: fetch whatever
this step needs via datastore/repository.py, call the pure modules/* logic, persist
the result, and return the PipelineState keys this node owns. Business logic itself
lives entirely in modules/* — nothing here should contain a scoring formula, a
matching heuristic, or a graph-construction rule.
"""
from __future__ import annotations

from datetime import datetime, timezone

from backend.config import load_scoring_config
from backend.datastore import repository
from backend.models.base import Case, Customer
from backend.models.pipeline_state import PipelineState
from backend.modules.ai_risk_assessment.assess import build_sar_filing, make_assessment, materialize_suggested_patterns
from backend.modules.case_ingestion.ingest import compute_lookback_window, ingest_case
from backend.modules.counterparty_enrichment.screen import screen_entities
from backend.modules.entity_consolidation.consolidate import (
    build_correspondent_party_entity_map,
    build_txn_to_entity_map,
    resolve_mentions,
)
from backend.modules.network_construction.build import _annotate_deeper_risk, build_network, expand_entity_history
from backend.modules.network_intelligence.assemble import assemble_dossier, build_network_summary
from backend.modules.pattern_detection.detect import detect_patterns


def case_ingestion_node(state: PipelineState) -> dict:
    case = repository.get_case(state["case_id"])
    if case is None:
        raise ValueError(f"Case not found: {state['case_id']}")
    customer = repository.get_customer(case.customer_id)
    if customer is None:
        raise ValueError(f"Customer not found: {case.customer_id}")

    config = load_scoring_config()
    all_customer_txns = repository.list_transactions_for_customer(customer.customer_id)
    all_correspondent_legs = repository.list_correspondent_legs_for_transactions(
        [t.transaction_id for t in all_customer_txns]
    )
    ingested = ingest_case(
        case, customer, all_customer_txns, config.history_lookback_months, all_correspondent_legs,
    )
    return dict(ingested)


def entity_consolidation_node(state: PipelineState) -> dict:
    existing = repository.list_canonical_entities()
    touched, _ = resolve_mentions(state["transactions"], existing, state["correspondent_transactions"])
    for entity in touched:
        repository.upsert_canonical_entity(entity)
    # Return the FULL registry relevant to this case (existing + touched), so
    # downstream nodes can resolve every transaction's counterparty without a
    # second registry fetch.
    all_relevant = {e.canonical_entity_id: e for e in existing}
    all_relevant.update({e.canonical_entity_id: e for e in touched})
    return {"canonical_entities": list(all_relevant.values())}


def counterparty_enrichment_node(state: PipelineState) -> dict:
    case = repository.get_case(state["case_id"])
    txn_to_entity = build_txn_to_entity_map(state["transactions"], state["canonical_entities"])
    txns_by_entity: dict[str, list] = {}
    for txn in state["transactions"]:
        eid = txn_to_entity.get(txn.transaction_id)
        if eid:
            txns_by_entity.setdefault(eid, []).append(txn)

    internal_customers = _internal_customers(state["canonical_entities"])

    enrichment = screen_entities(
        state["canonical_entities"], txns_by_entity, internal_customers, as_of=case.dra_trigger_date,
    )
    for record in enrichment.values():
        repository.upsert_enrichment(record)
    return {"enrichment": enrichment}


def pattern_detection_node(state: PipelineState) -> dict:
    config = load_scoring_config()
    case = repository.get_case(state["case_id"])
    customer = repository.get_customer(state["customer_id"])
    alerts = repository.list_alerts_for_case(state["case_id"])
    txn_to_entity = build_txn_to_entity_map(state["transactions"], state["canonical_entities"])
    correspondent_party_to_entity = build_correspondent_party_entity_map(
        state["correspondent_transactions"], state["canonical_entities"]
    )
    window_start, _ = compute_lookback_window(case.dra_trigger_date, config.history_lookback_months)
    pattern_weights = config.structure.pattern_weights.model_dump()

    # state["canonical_entities"] is the FULL persistent registry (every entity
    # from every case ever processed — entity_consolidation_node needs the whole
    # thing to match new mentions against). detect_cross_case must only ever see
    # entities that are actually this case's own counterparties (its own
    # transactions + revealed correspondent-leg parties) — otherwise it flags an
    # entity that belongs to a completely unrelated case's network purely
    # because it happens to sit in the same global registry with an early
    # first_seen_date.
    case_entity_ids = set(txn_to_entity.values()) | set(correspondent_party_to_entity.values())
    case_entities = [e for e in state["canonical_entities"] if e.canonical_entity_id in case_entity_ids]

    patterns, bridges = detect_patterns(
        state["case_id"], state["transactions"], txn_to_entity, case_entities,
        customer.full_name, alerts, window_start, pattern_weights,
        correspondent_legs=state["correspondent_transactions"],
        correspondent_party_to_entity=correspondent_party_to_entity,
        circular_flow_max_cycle_len=config.circular_flow_max_cycle_len,
        circular_flow_max_span_days=config.circular_flow_max_span_days,
    )
    repository.delete_patterns_and_bridges_for_case(state["case_id"])
    for pattern in patterns:
        repository.upsert_pattern(pattern)
    for bridge in bridges:
        repository.upsert_pattern_transaction_bridge(bridge)
    return {"patterns": patterns}


def network_construction_node(state: PipelineState) -> dict:
    config = load_scoring_config()
    case = repository.get_case(state["case_id"])
    customer = repository.get_customer(state["customer_id"])
    alerts = repository.list_alerts_for_case(state["case_id"])
    txn_to_entity = build_txn_to_entity_map(state["transactions"], state["canonical_entities"])

    own_txn_ids = {t.transaction_id for t in state["transactions"]}
    hop2_txns_by_entity: dict[str, list] = {}
    hop2_other_customers: dict[str, object] = {}
    for entity in state["canonical_entities"]:
        if entity.is_hsbc_customer:
            continue
        found = []
        for variant in entity.raw_name_variants:
            found.extend(repository.list_transactions_by_counterparty_name(variant))
        found = [t for t in found if t.transaction_id not in own_txn_ids and t.customer_id != state["customer_id"]]
        if found:
            hop2_txns_by_entity[entity.canonical_entity_id] = found
            for txn in found:
                if txn.customer_id not in hop2_other_customers:
                    other = repository.get_customer(txn.customer_id)
                    if other is not None:
                        hop2_other_customers[txn.customer_id] = other

    prior_case_rows = repository.list_cases_for_customer(state["customer_id"], exclude_case_id=state["case_id"])
    network_level_links = repository.list_prior_network_links(
        list(set(txn_to_entity.values())), exclude_case_id=state["case_id"],
    )
    correspondent_party_to_entity = build_correspondent_party_entity_map(
        state["correspondent_transactions"], state["canonical_entities"]
    )
    window_start, window_end = compute_lookback_window(case.dra_trigger_date, config.history_lookback_months)
    # Deep expansion (hop 3+) needs to resolve mentions against the FULL persistent
    # registry, not just this case's own narrowed set — the whole point (per
    # CLAUDE.md's cross-case linkage design) is that a deep-hop counterparty may
    # already be a known entity from a different case.
    full_entity_registry = repository.list_canonical_entities()

    nodes, edges, deep_entities, deep_enrichment = build_network(
        case, customer, state["transactions"], state["canonical_entities"], txn_to_entity,
        state["enrichment"], state["patterns"], alerts, config,
        hop2_transactions_by_entity=hop2_txns_by_entity,
        hop2_other_customers=hop2_other_customers,
        subject_prior_case_rows=prior_case_rows,
        network_level_prior_links=network_level_links,
        correspondent_legs=state["correspondent_transactions"],
        correspondent_party_to_entity=correspondent_party_to_entity,
        window_start=window_start,
        window_end=window_end,
        full_entity_registry=full_entity_registry,
        fetch_customer_transactions=repository.list_transactions_for_customer,
        fetch_transactions_by_counterparty_name=repository.list_transactions_by_counterparty_name,
        fetch_customer=repository.get_customer,
    )
    repository.delete_graph_nodes_for_case(state["case_id"])
    repository.delete_graph_edges_for_case(state["case_id"])
    for node in nodes:
        repository.upsert_graph_node(node)
    for edge in edges:
        repository.upsert_graph_edge(edge)

    result: dict = {"graph_nodes": nodes, "graph_edges": edges}
    if deep_entities:
        for entity in deep_entities:
            repository.upsert_canonical_entity(entity)
        merged_entities = {e.canonical_entity_id: e for e in state["canonical_entities"]}
        merged_entities.update({e.canonical_entity_id: e for e in deep_entities})
        result["canonical_entities"] = list(merged_entities.values())
    if deep_enrichment:
        for record in deep_enrichment.values():
            repository.upsert_enrichment(record)
        result["enrichment"] = {**state["enrichment"], **deep_enrichment}
    return result


def _internal_customers(entities) -> dict[str, Customer]:
    ids = {e.hsbc_customer_id for e in entities if e.is_hsbc_customer and e.hsbc_customer_id}
    customers: dict[str, Customer] = {}
    for cid in ids:
        c = repository.get_customer(cid)
        if c is not None:
            customers[cid] = c
    return customers


def _prior_cases_by_id(graph_nodes) -> dict[str, Case]:
    ids = {n.prior_case_id for n in graph_nodes if n.entity_type == "PRIOR_CASE" and n.prior_case_id}
    cases = {}
    for pcid in ids:
        pc = repository.get_case(pcid)
        if pc is not None:
            cases[pcid] = pc
    return cases


def network_intelligence_assembly_node(state: PipelineState) -> dict:
    """Deterministic, no LLM: bundles graph topology, enrichment, patterns (with
    full participant/transaction detail), and prior/cross-case links into one
    structured CaseDossier — the sole input the AI Risk Decision Engine reasons
    over. Also computes the objective structural CaseNetworkSummary facts."""
    case = repository.get_case(state["case_id"])
    customer = repository.get_customer(state["customer_id"])
    alerts = repository.list_alerts_for_case(state["case_id"])
    internal_customers = _internal_customers(state["canonical_entities"])
    prior_cases_by_id = _prior_cases_by_id(state["graph_nodes"])

    dossier = assemble_dossier(
        case, customer, state["graph_nodes"], state["graph_edges"], state["enrichment"],
        state["canonical_entities"], internal_customers, state["patterns"], prior_cases_by_id,
        alerts, state["transactions"], state["correspondent_transactions"],
    )
    summary = build_network_summary(case, state["graph_nodes"], state["patterns"])
    repository.upsert_case_network_summary(summary)

    if case.case_status == "Closed":
        # ai_risk_assessment_node (which normally owns this cleanup) is skipped
        # entirely for closed cases via the conditional edge after this node — so
        # any stale recommendation/filing that predates that rule, or predates this
        # case's status changing from Open to Closed, must be purged here instead.
        # A closed case's real decision lives on Case.investigator_decision; the UI
        # must never show a leftover AI recommendation in its place.
        repository.delete_ai_recommendation_for_case(state["case_id"])
        repository.delete_sar_filing_for_case(state["case_id"])

    return {"case_dossier": dossier, "network_summary": summary}


def ai_risk_assessment_node(state: PipelineState) -> dict:
    """The decision itself: an LLM at temperature 0 given the CaseDossier, or the
    deterministic fallback engine when no OPENAI_API_KEY is configured."""
    config = load_scoring_config()
    case = repository.get_case(state["case_id"])
    customer = repository.get_customer(state["customer_id"])
    txn_to_entity = build_txn_to_entity_map(state["transactions"], state["canonical_entities"])
    prior_cases_by_id = _prior_cases_by_id(state["graph_nodes"])

    recommendation = make_assessment(
        case, customer, state["case_dossier"], state["graph_nodes"], state["enrichment"],
        state["patterns"], state["transactions"], txn_to_entity, prior_cases_by_id, config,
    )
    repository.delete_ai_recommendation_for_case(state["case_id"])
    repository.upsert_ai_recommendation(recommendation)
    # Clean up unconditionally: if a prior run's decision was SAR and this run's
    # isn't, sar_filing_node won't run to replace it — the stale filing must still go.
    repository.delete_sar_filing_for_case(state["case_id"])
    return {"recommendation": recommendation}


def network_annotation_node(state: PipelineState) -> dict:
    """Loops the decision back onto the persisted graph: writes llm_risk_level/
    llm_rationale onto exactly the nodes/edges the engine flagged. Additive only —
    never touches pattern_participant or any other existing flag, so the baseline
    "pre-highlight detected patterns" behavior is preserved underneath this layer."""
    recommendation = state["recommendation"]
    nodes_by_id = {n.node_id: n for n in state["graph_nodes"]}
    edges_by_id = {e.edge_id: e for e in state["graph_edges"]}

    for risky_entity in recommendation.risky_entities:
        node = nodes_by_id.get(risky_entity.node_id)
        if node is None:
            continue
        updated = node.model_copy(update={
            "llm_risk_level": risky_entity.risk_level, "llm_rationale": risky_entity.rationale,
        })
        repository.upsert_graph_node(updated)
        nodes_by_id[node.node_id] = updated

    for risky_edge in recommendation.risky_edges:
        edge = edges_by_id.get(risky_edge.edge_id)
        if edge is None:
            continue
        updated = edge.model_copy(update={
            "llm_risk_level": risky_edge.risk_level, "llm_rationale": risky_edge.rationale,
        })
        repository.upsert_graph_edge(updated)
        edges_by_id[edge.edge_id] = updated

    # Structural patterns the engine spotted narratively (from the dossier's raw
    # entity/edge detail) that no deterministic detector in modules/pattern_detection
    # caught — materialize them as real, detected_by="AI" PatternRecord rows so they
    # show up on the Patterns tab too, additive alongside the rule-detected ones.
    nodes = list(nodes_by_id.values())
    edges = list(edges_by_id.values())
    ai_patterns = materialize_suggested_patterns(recommendation, nodes, state["patterns"])
    for pattern in ai_patterns:
        repository.upsert_pattern(pattern)
    all_patterns = state["patterns"] + ai_patterns

    # Extended-history expansion for the entities the AI surfaced: participants of a
    # pattern the deterministic detectors missed, plus any entity it flagged risky.
    # Rule-detected participants already got this deepening in network_construction, so
    # they're excluded here to avoid redundant queries (the helper is idempotent either
    # way). Same 3-month pre-history deepening, same shared budget.
    config = load_scoring_config()
    rule_participant_ids = {eid for p in state["patterns"] for eid in p.participant_canonical_entity_ids}
    ai_participant_ids = {eid for p in ai_patterns for eid in p.participant_canonical_entity_ids}
    ai_risky_node_ids = {rk.node_id for rk in recommendation.risky_entities}
    trigger_nodes = [
        n for n in nodes
        if n.entity_type != "SUBJECT" and n.hop >= 1 and n.canonical_entity_id
        and n.canonical_entity_id not in rule_participant_ids
        and (n.canonical_entity_id in ai_participant_ids or n.node_id in ai_risky_node_ids)
    ]

    grew = False
    working_enrichment = dict(state["enrichment"])
    ext_entities: list = []
    subject_node = next((n for n in nodes if n.entity_type == "SUBJECT"), None)
    if trigger_nodes and subject_node is not None:
        case = repository.get_case(state["case_id"])
        _, window_end = compute_lookback_window(case.dra_trigger_date, config.history_lookback_months)
        pre_node_ids = {n.node_id for n in nodes}
        nodes_by_entity_id = {n.canonical_entity_id: n for n in nodes if n.canonical_entity_id}
        ext_entities, _ext_enrichment = expand_entity_history(
            state["case_id"], trigger_nodes, state["customer_id"], subject_node.node_id,
            repository.list_canonical_entities(), working_enrichment,
            config.pattern_participant_extra_lookback_months, window_end, edges,
            repository.list_transactions_for_customer,
            repository.list_transactions_by_counterparty_name,
            repository.get_customer, config.max_deep_expansion_nodes,
            nodes, nodes_by_entity_id, datetime.now(timezone.utc),
        )
        if any(n.node_id not in pre_node_ids for n in nodes):
            grew = True
            _annotate_deeper_risk(nodes, edges)
            for entity in ext_entities:
                repository.upsert_canonical_entity(entity)
            for record in _ext_enrichment.values():
                repository.upsert_enrichment(record)
            for node in nodes:
                repository.upsert_graph_node(node)
            for edge in edges:
                repository.upsert_graph_edge(edge)

    network_summary = state["network_summary"]
    if ai_patterns or grew:
        case = repository.get_case(state["case_id"])
        network_summary = build_network_summary(case, nodes, all_patterns)
        repository.upsert_case_network_summary(network_summary)

    result: dict = {
        "graph_nodes": nodes,
        "graph_edges": edges,
        "patterns": all_patterns,
        "network_summary": network_summary,
    }
    if grew:
        merged_entities = {e.canonical_entity_id: e for e in state["canonical_entities"]}
        merged_entities.update({e.canonical_entity_id: e for e in ext_entities})
        result["canonical_entities"] = list(merged_entities.values())
        result["enrichment"] = working_enrichment
    return result


def sar_filing_node(state: PipelineState) -> dict:
    case = repository.get_case(state["case_id"])
    filing = build_sar_filing(case, state["case_dossier"], state["patterns"], state["recommendation"])
    repository.upsert_sar_filing(filing)
    return {}
