"""One node function per pipeline module. Node functions are thin: fetch whatever
this step needs via datastore/repository.py, call the pure modules/* logic, persist
the result, and return the PipelineState keys this node owns. Business logic itself
lives entirely in modules/* — nothing here should contain a scoring formula, a
matching heuristic, or a graph-construction rule.
"""
from __future__ import annotations

from backend.config import load_scoring_config
from backend.datastore import repository
from backend.models.pipeline_state import PipelineState
from backend.modules.ai_recommendation.recommend import build_sar_filing, make_recommendation
from backend.modules.case_ingestion.ingest import compute_lookback_window, ingest_case
from backend.modules.counterparty_enrichment.screen import screen_entities
from backend.modules.entity_consolidation.consolidate import (
    build_correspondent_party_entity_map,
    build_txn_to_entity_map,
    resolve_mentions,
)
from backend.modules.network_construction.build import build_network
from backend.modules.pattern_detection.detect import detect_patterns
from backend.modules.risk_scoring.score import compute_case_score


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

    internal_customer_ids = {
        e.hsbc_customer_id for e in state["canonical_entities"]
        if e.is_hsbc_customer and e.hsbc_customer_id
    }
    internal_customers = {}
    for cid in internal_customer_ids:
        customer = repository.get_customer(cid)
        if customer is not None:
            internal_customers[cid] = customer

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

    patterns, bridges = detect_patterns(
        state["case_id"], state["transactions"], txn_to_entity, state["canonical_entities"],
        customer.full_name, alerts, window_start, pattern_weights,
        correspondent_legs=state["correspondent_transactions"],
        correspondent_party_to_entity=correspondent_party_to_entity,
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
    correspondent_party_to_entity = build_correspondent_party_entity_map(
        state["correspondent_transactions"], state["canonical_entities"]
    )

    nodes, edges = build_network(
        case, customer, state["transactions"], state["canonical_entities"], txn_to_entity,
        state["enrichment"], state["patterns"], alerts, config,
        hop2_transactions_by_entity=hop2_txns_by_entity,
        hop2_other_customers=hop2_other_customers,
        subject_prior_case_rows=prior_case_rows,
        correspondent_legs=state["correspondent_transactions"],
        correspondent_party_to_entity=correspondent_party_to_entity,
    )
    repository.delete_graph_nodes_for_case(state["case_id"])
    repository.delete_graph_edges_for_case(state["case_id"])
    for node in nodes:
        repository.upsert_graph_node(node)
    for edge in edges:
        repository.upsert_graph_edge(edge)
    return {"graph_nodes": nodes, "graph_edges": edges}


def risk_scoring_node(state: PipelineState) -> dict:
    config = load_scoring_config()
    case = repository.get_case(state["case_id"])
    txn_to_entity = build_txn_to_entity_map(state["transactions"], state["canonical_entities"])

    breakdown, summary = compute_case_score(
        case, state["graph_nodes"], state["enrichment"], state["patterns"],
        state["transactions"], txn_to_entity, config,
    )
    repository.upsert_case_network_summary(summary)
    return {"score_breakdown": breakdown, "network_summary": summary}


def ai_recommendation_node(state: PipelineState) -> dict:
    config = load_scoring_config()
    case = repository.get_case(state["case_id"])
    customer = repository.get_customer(state["customer_id"])

    recommendation = make_recommendation(
        case, customer, state["network_summary"], state["score_breakdown"], state["patterns"], config,
    )
    repository.delete_ai_recommendation_for_case(state["case_id"])
    repository.upsert_ai_recommendation(recommendation)
    # Clean up unconditionally: if a prior run's decision was SAR and this run's
    # isn't, sar_filing_node won't run to replace it — the stale filing must still go.
    repository.delete_sar_filing_for_case(state["case_id"])
    return {"recommendation": recommendation}


def sar_filing_node(state: PipelineState) -> dict:
    case = repository.get_case(state["case_id"])
    filing = build_sar_filing(case, state["score_breakdown"], state["patterns"])
    repository.upsert_sar_filing(filing)
    return {}
