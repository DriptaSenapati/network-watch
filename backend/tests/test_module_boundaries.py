"""One integration test per module boundary: seed -> run that module (and its
dependencies) for a known case -> assert the expected structure exists. Turns
"should work" into an executable acceptance check per module, per CLAUDE.md.

Runs against the local SQLite datastore (SQLITE_DB_PATH in .env, or the project-root
default).
"""
from __future__ import annotations

from datetime import date

import pytest

from backend.config import load_scoring_config
from backend.datastore import repository
from backend.models.base import Case, Customer, Transaction
from backend.modules.case_ingestion.ingest import ingest_case
from backend.modules.counterparty_enrichment.screen import screen_entities
from backend.modules.entity_consolidation.consolidate import (
    build_correspondent_party_entity_map,
    build_txn_to_entity_map,
    resolve_mentions,
)
from backend.modules.network_construction.build import build_network
from backend.modules.pattern_detection.detect import detect_patterns
from backend.modules.risk_scoring.score import compute_case_score
from backend.seed import main as seed_main

C002 = "CASE-2026-00422"
C010 = "CASE-2026-00440"


@pytest.fixture(scope="module", autouse=True)
def seeded_database():
    seed_main()


@pytest.fixture(scope="module")
def config():
    return load_scoring_config()


def _load_case_and_customer(case_id: str) -> tuple[Case, Customer]:
    case = repository.get_case(case_id)
    customer = repository.get_customer(case.customer_id)
    return case, customer


def _load_correspondent_legs(txns: list[Transaction]):
    return repository.list_correspondent_legs_for_transactions([t.transaction_id for t in txns])


def test_case_ingestion_windows_transactions_to_lookback(config):
    case, customer = _load_case_and_customer(C002)
    all_txns = repository.list_transactions_for_customer(customer.customer_id)
    state = ingest_case(case, customer, all_txns, config.history_lookback_months)
    assert state["case_id"] == C002
    assert len(state["transactions"]) > 0
    assert all(isinstance(t, Transaction) for t in state["transactions"])


def test_entity_consolidation_collapses_name_variants():
    case, customer = _load_case_and_customer(C002)
    txns = repository.list_transactions_for_customer(customer.customer_id)
    correspondent_legs = _load_correspondent_legs(txns)
    entities, mapping = resolve_mentions(txns, existing_entities=[], correspondent_legs=correspondent_legs)
    crestline = [e for e in entities if any("crestline" in v.lower() for v in e.raw_name_variants)]
    assert len(crestline) == 1
    # "Crestline Global FZE" (transactions.cpy_name) + "CRESTLINE GLBL FZE LLC"
    # (correspondent_transactions.originator_name) must collapse onto one entity.
    assert len(crestline[0].raw_name_variants) == 2
    assert mapping["TXN-2026-769950"] == crestline[0].canonical_entity_id

    party_map = build_correspondent_party_entity_map(correspondent_legs, entities)
    leg = correspondent_legs[0]
    assert party_map[f"{leg.correspondent_txn_id}:ORIGINATOR"] == crestline[0].canonical_entity_id


def test_counterparty_enrichment_screens_internal_customer():
    case, customer = _load_case_and_customer(C002)
    txns = repository.list_transactions_for_customer(customer.customer_id)
    entities, mapping = resolve_mentions(txns, existing_entities=[])
    txns_by_entity: dict[str, list[Transaction]] = {}
    for t in txns:
        eid = mapping.get(t.transaction_id)
        if eid:
            txns_by_entity.setdefault(eid, []).append(t)
    internal_ids = {e.hsbc_customer_id for e in entities if e.is_hsbc_customer and e.hsbc_customer_id}
    internal_customers = {cid: repository.get_customer(cid) for cid in internal_ids}
    enrichment = screen_entities(entities, txns_by_entity, internal_customers, as_of=case.dra_trigger_date)
    ashcroft = next(e for e in entities if e.canonical_entity_id == "CE-INT-CUST-40210")
    assert enrichment[ashcroft.canonical_entity_id].is_hsbc_customer is True
    assert enrichment[ashcroft.canonical_entity_id].kyc_status == "Active"


def test_pattern_detection_finds_dra_corroborated_circular_flow(config):
    case, customer = _load_case_and_customer(C002)
    txns = repository.list_transactions_for_customer(customer.customer_id)
    correspondent_legs = _load_correspondent_legs(txns)
    entities, mapping = resolve_mentions(txns, existing_entities=[], correspondent_legs=correspondent_legs)
    correspondent_party_to_entity = build_correspondent_party_entity_map(correspondent_legs, entities)
    alerts = repository.list_alerts_for_case(C002)
    pattern_weights = config.structure.pattern_weights.model_dump()
    patterns, bridges = detect_patterns(
        C002, txns, mapping, entities, customer.full_name, alerts, date(2026, 1, 3), pattern_weights,
        correspondent_legs=correspondent_legs, correspondent_party_to_entity=correspondent_party_to_entity,
    )
    assert len(patterns) == 1
    assert patterns[0].pattern_type == "CIRCULAR_FLOW"
    assert patterns[0].dra_corroborated
    # 2 real transaction legs (subject->Crestline, Bluepeak->subject) + 1
    # correspondent leg (Crestline->Bluepeak, revealed only via correspondent data).
    assert len(patterns[0].transaction_ids) == 2
    assert len(patterns[0].correspondent_txn_ids) == 1
    assert len(bridges) == 3
    assert {b.role for b in bridges} == {"Initiator", "Hop_1", "Completion"}
    correspondent_bridge = next(b for b in bridges if b.role == "Hop_1")
    assert correspondent_bridge.leg_kind == "CORRESPONDENT_LEG"
    assert correspondent_bridge.transaction_id == patterns[0].correspondent_txn_ids[0]


def test_network_construction_builds_supernode_for_c010(config):
    case, customer = _load_case_and_customer(C010)
    txns = repository.list_transactions_for_customer(customer.customer_id)
    entities, mapping = resolve_mentions(txns, existing_entities=[])
    alerts = repository.list_alerts_for_case(C010)
    txns_by_entity: dict[str, list[Transaction]] = {}
    for t in txns:
        eid = mapping.get(t.transaction_id)
        if eid:
            txns_by_entity.setdefault(eid, []).append(t)
    enrichment = screen_entities(entities, txns_by_entity, {}, as_of=case.dra_trigger_date)
    nodes, edges = build_network(case, customer, txns, entities, mapping, enrichment, [], alerts, config)
    supernodes = [n for n in nodes if n.is_supernode]
    assert len(supernodes) == 1
    assert supernodes[0].supernode_member_count == 240
    alerted_node = next(n for n in nodes if "hargreaves" in n.label.lower())
    assert alerted_node.visibility_tier == 1


def test_risk_scoring_produces_full_breakdown_for_c002(config):
    case, customer = _load_case_and_customer(C002)
    txns = repository.list_transactions_for_customer(customer.customer_id)
    correspondent_legs = _load_correspondent_legs(txns)
    entities, mapping = resolve_mentions(txns, existing_entities=[], correspondent_legs=correspondent_legs)
    correspondent_party_to_entity = build_correspondent_party_entity_map(correspondent_legs, entities)
    alerts = repository.list_alerts_for_case(C002)
    txns_by_entity: dict[str, list[Transaction]] = {}
    for t in txns:
        eid = mapping.get(t.transaction_id)
        if eid:
            txns_by_entity.setdefault(eid, []).append(t)
    enrichment = screen_entities(entities, txns_by_entity, {}, as_of=case.dra_trigger_date)
    pattern_weights = config.structure.pattern_weights.model_dump()
    patterns, _ = detect_patterns(
        C002, txns, mapping, entities, customer.full_name, alerts, date(2026, 1, 3), pattern_weights,
        correspondent_legs=correspondent_legs, correspondent_party_to_entity=correspondent_party_to_entity,
    )
    nodes, edges = build_network(
        case, customer, txns, entities, mapping, enrichment, patterns, alerts, config,
        correspondent_legs=correspondent_legs, correspondent_party_to_entity=correspondent_party_to_entity,
    )
    breakdown, summary = compute_case_score(case, nodes, enrichment, patterns, txns, mapping, config)
    assert breakdown.band == summary.band == "SAR"
    assert breakdown.structure_score == pytest.approx(100.0)
    assert len(breakdown.entity_breakdowns) == len(nodes) - sum(1 for n in nodes if n.entity_type == "PRIOR_CASE" or n.is_supernode)

    correspondent_edges = [e for e in edges if e.edge_kind == "CORRESPONDENT_LEG"]
    assert len(correspondent_edges) == 1
    crestline = next(e for e in entities if any("crestline" in v.lower() for v in e.raw_name_variants))
    bluepeak = next(e for e in entities if any("bluepeak" in v.lower() for v in e.raw_name_variants))
    edge = correspondent_edges[0]
    source_node = next(n for n in nodes if n.node_id == edge.source_node_id)
    target_node = next(n for n in nodes if n.node_id == edge.target_node_id)
    assert source_node.canonical_entity_id == crestline.canonical_entity_id
    assert target_node.canonical_entity_id == bluepeak.canonical_entity_id
