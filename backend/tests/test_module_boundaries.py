"""One integration test per module boundary: seed -> run that module (and its
dependencies) for a known case -> assert the expected structure exists. Turns
"should work" into an executable acceptance check per module, per CLAUDE.md.

Runs against the local SQLite datastore (SQLITE_DB_PATH in .env, or the project-root
default).
"""
from __future__ import annotations

from datetime import date, datetime, timezone

import pytest

from backend.config import load_scoring_config
from backend.datastore import repository
from backend.models.base import Case, Customer, Transaction
from backend.models.canonical_entity import CanonicalEntity
from backend.models.graph import GraphEdge, GraphNode
from backend.modules.case_ingestion.ingest import ingest_case
from backend.modules.counterparty_enrichment.screen import screen_entities
from backend.modules.entity_consolidation.consolidate import (
    build_correspondent_party_entity_map,
    build_txn_to_entity_map,
    resolve_mentions,
)
from backend.modules.ai_risk_assessment.assess import run_fallback_assessment
from backend.modules.network_construction.build import build_network, expand_entity_history
from backend.modules.network_intelligence.assemble import assemble_dossier
from backend.modules.pattern_detection.detect import detect_circular_flow, detect_patterns
from backend.seed import main as seed_main

C002 = "CASE-2026-00422"
C010 = "CASE-2026-00440"


@pytest.fixture(scope="module", autouse=True)
def seeded_database():
    repository.clear_runtime_collections()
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
    # C002's real transaction history also now triggers the pre-existing CROSS_CASE
    # proxy pattern (unrelated to this redesign) alongside the flagship CIRCULAR_FLOW
    # one — assert on the circular-flow pattern specifically rather than assuming
    # it's the only one detected.
    circular_flow = next(p for p in patterns if p.pattern_type == "CIRCULAR_FLOW")
    assert circular_flow.dra_corroborated
    # 2 real transaction legs (subject->Crestline, Bluepeak->subject) + 1
    # correspondent leg (Crestline->Bluepeak, revealed only via correspondent data).
    assert len(circular_flow.transaction_ids) == 2
    assert len(circular_flow.correspondent_txn_ids) == 1
    circular_flow_bridges = [b for b in bridges if b.pattern_id == circular_flow.pattern_id]
    assert len(circular_flow_bridges) == 3
    assert {b.role for b in circular_flow_bridges} == {"Initiator", "Hop_1", "Completion"}
    correspondent_bridge = next(b for b in circular_flow_bridges if b.role == "Hop_1")
    assert correspondent_bridge.leg_kind == "CORRESPONDENT_LEG"
    assert correspondent_bridge.transaction_id == circular_flow.correspondent_txn_ids[0]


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
    nodes, edges, _, _ = build_network(case, customer, txns, entities, mapping, enrichment, [], alerts, config)
    supernodes = [n for n in nodes if n.is_supernode]
    assert len(supernodes) == 1
    assert supernodes[0].supernode_member_count == 240
    alerted_node = next(n for n in nodes if "hargreaves" in n.label.lower())
    assert alerted_node.visibility_tier == 1


def _build_c002_network(config):
    """Shared setup for the dossier-assembly and fallback-assessment tests below —
    reruns entity consolidation -> enrichment -> patterns -> network construction for
    C002 exactly as the pipeline would, without touching the datastore."""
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
    nodes, edges, _, _ = build_network(
        case, customer, txns, entities, mapping, enrichment, patterns, alerts, config,
        correspondent_legs=correspondent_legs, correspondent_party_to_entity=correspondent_party_to_entity,
    )
    return case, customer, txns, correspondent_legs, entities, mapping, enrichment, patterns, alerts, nodes, edges


def test_network_construction_correspondent_edge_resolves_to_correct_entities(config):
    case, customer, txns, correspondent_legs, entities, mapping, enrichment, patterns, alerts, nodes, edges = (
        _build_c002_network(config)
    )
    correspondent_edges = [e for e in edges if e.edge_kind == "CORRESPONDENT_LEG"]
    assert len(correspondent_edges) == 1
    crestline = next(e for e in entities if any("crestline" in v.lower() for v in e.raw_name_variants))
    bluepeak = next(e for e in entities if any("bluepeak" in v.lower() for v in e.raw_name_variants))
    edge = correspondent_edges[0]
    source_node = next(n for n in nodes if n.node_id == edge.source_node_id)
    target_node = next(n for n in nodes if n.node_id == edge.target_node_id)
    assert source_node.canonical_entity_id == crestline.canonical_entity_id
    assert target_node.canonical_entity_id == bluepeak.canonical_entity_id


def test_dossier_assembly_carries_full_pattern_and_transaction_detail(config):
    case, customer, txns, correspondent_legs, entities, mapping, enrichment, patterns, alerts, nodes, edges = (
        _build_c002_network(config)
    )
    dossier = assemble_dossier(
        case, customer, nodes, edges, enrichment, entities, internal_customers={}, patterns=patterns,
        prior_cases_by_id={}, alerts=alerts, transactions=txns, correspondent_legs=correspondent_legs,
    )
    # C002's real transaction history also now triggers the pre-existing CROSS_CASE
    # proxy pattern (unrelated to this redesign) alongside the flagship CIRCULAR_FLOW
    # one — assert on the circular-flow pattern specifically rather than assuming
    # it's the only one detected.
    circular_flow = next(p for p in dossier.patterns if p.pattern_type == "CIRCULAR_FLOW")
    assert circular_flow.dra_corroborated
    # Full participant node detail inline, not just labels — hop/tier/KYC visible.
    assert len(circular_flow.participants) == 2
    assert all(p.hop is not None for p in circular_flow.participants)
    # The actual transaction line items (2 real legs + 1 correspondent leg), not IDs.
    assert len(circular_flow.transactions) == 3
    assert any(t.leg_kind == "CORRESPONDENT_LEG" for t in circular_flow.transactions)

    # Every edge carries its transfer window.
    txn_edges = [e for e in dossier.edges if e.edge_kind in ("TRANSACTION", "CORRESPONDENT_LEG")]
    assert all(e.first_transaction_date is not None for e in txn_edges)


def test_fallback_assessment_escalates_c002(config):
    """Exercises run_fallback_assessment directly (bypassing get_openai_client
    entirely) so this test is deterministic and offline regardless of whether
    OPENAI_API_KEY happens to be set in the environment running it.

    Asserts the pattern is escalated (SAR or EDD), not Dismiss — per CLAUDE.md's
    calibration philosophy, the exact band is a formula/config detail, not
    something to assert directly; the structural fact that matters is that this
    fallback deterministic engine (a secondary safety net, not the primary LLM
    decision path — see test_calibration.py for the real end-to-end decision) does
    not clear a corroborated circular-flow pattern outright."""
    case, customer, txns, correspondent_legs, entities, mapping, enrichment, patterns, alerts, nodes, edges = (
        _build_c002_network(config)
    )
    dossier = assemble_dossier(
        case, customer, nodes, edges, enrichment, entities, internal_customers={}, patterns=patterns,
        prior_cases_by_id={}, alerts=alerts, transactions=txns, correspondent_legs=correspondent_legs,
    )
    decision = run_fallback_assessment(
        case, dossier, nodes, enrichment, patterns, txns, mapping, prior_cases_by_id={}, config=config,
    )
    assert decision.decision != "Dismiss"
    assert 0.5 <= decision.confidence <= 0.99
    assert len(decision.risky_entities) > 0
    assert decision.ai_risk_score > 0


def test_circular_flow_detected_entity_wise_without_uetr(config):
    """C002's round-trip must be found purely from the resolved entity graph across
    the transactions + correspondent tables — no reliance on the (demo-only) shared
    SWIFT-UETR chain convention. Stripping every UETR still fires the pattern; it just
    stops being flagged UETR-corroborated."""
    case, customer = _load_case_and_customer(C002)
    txns = repository.list_transactions_for_customer(customer.customer_id)
    correspondent_legs = _load_correspondent_legs(txns)
    entities, mapping = resolve_mentions(txns, existing_entities=[], correspondent_legs=correspondent_legs)
    party_map = build_correspondent_party_entity_map(correspondent_legs, entities)
    alerts = repository.list_alerts_for_case(C002)
    weight = config.structure.pattern_weights.CIRCULAR_FLOW

    no_uetr_txns = [t.model_copy(update={"swift_uetr": None}) for t in txns]
    no_uetr_legs = [leg.model_copy(update={"swift_uetr": None}) for leg in correspondent_legs]

    patterns, bridges = detect_circular_flow(
        C002, no_uetr_txns, mapping, customer.full_name, alerts, weight,
        correspondent_legs=no_uetr_legs, correspondent_party_to_entity=party_map,
        max_cycle_len=config.circular_flow_max_cycle_len,
        max_span_days=config.circular_flow_max_span_days,
    )
    circular = next(p for p in patterns if p.pattern_type == "CIRCULAR_FLOW")
    assert len(circular.transaction_ids) == 2
    assert len(circular.correspondent_txn_ids) == 1  # the Crestline->Bluepeak hop
    assert circular.dra_corroborated
    assert "entity flow" in circular.description
    assert "UETR-corroborated" not in circular.description  # no UETR present to corroborate


def test_two_leg_uetr_bounce_detected_as_secondary_signal(config):
    """A plain 2-leg round-trip with no intermediate inter-party hop is deliberately
    NOT reported by the entity-wise pass (that shape is ordinary pay/refund business).
    The secondary SWIFT-UETR pass still catches it when the two legs share one payment's
    UETR chain — the single-payment multi-bank-routing case the user called out."""
    template = repository.list_transactions_for_customer(
        repository.get_case(C002).customer_id
    )[0]
    subject_name = "Subject Co"
    base_uetr = "aaaaaaaa-bbbb-cccc-{seq}-dddddddddddd"
    out_leg = template.model_copy(update={
        "transaction_id": "TXN-BOUNCE-OUT", "cpy_name": "MIRROR HOLDINGS LTD",
        "debit_credit_indicator": "D", "transaction_date": date(2025, 12, 1),
        "amount_usd": 500000.0, "swift_uetr": base_uetr.format(seq="0001"),
    })
    back_leg = template.model_copy(update={
        "transaction_id": "TXN-BOUNCE-BACK", "cpy_name": "MIRROR HOLDINGS LTD",
        "debit_credit_indicator": "C", "transaction_date": date(2025, 12, 6),
        "amount_usd": 495000.0, "swift_uetr": base_uetr.format(seq="0002"),
    })
    two_legs = [out_leg, back_leg]
    entities, mapping = resolve_mentions(two_legs, existing_entities=[])
    weight = config.structure.pattern_weights.CIRCULAR_FLOW

    patterns, _ = detect_circular_flow(
        "TEST-BOUNCE", two_legs, mapping, subject_name, [], weight,
        max_cycle_len=config.circular_flow_max_cycle_len,
        max_span_days=config.circular_flow_max_span_days,
    )
    circular = [p for p in patterns if p.pattern_type == "CIRCULAR_FLOW"]
    assert len(circular) == 1
    assert "SWIFT UETR chain" in circular[0].description  # secondary path, not entity flow
    assert set(circular[0].transaction_ids) == {"TXN-BOUNCE-OUT", "TXN-BOUNCE-BACK"}


def test_expand_entity_history_covers_pre_and_current_window(config):
    """The extra pre-history is ADDITIVE on top of the current period: a participant's
    counterparties are surfaced both from the months before its earliest visible
    transaction AND from the current window through window_end — but nothing after
    window_end. Missing the current-window rows would drop flows the subject's own
    window never recorded, so the window must not stop at `earliest`."""
    now = datetime.now(timezone.utc)
    template_txn = repository.list_transactions_for_customer(repository.get_case(C002).customer_id)[0]
    template_cust = repository.get_customer(repository.get_case(C002).customer_id)

    earliest = date(2026, 1, 1)   # participant's earliest visible transaction
    window_end = date(2026, 3, 31)
    participant = GraphNode(
        node_id="NODE-TESTX-CE-PART", case_id="TESTX", entity_type="COUNTERPARTY",
        canonical_entity_id="CE-PART", label="Acme Corp", hop=1, visibility_tier=1,
        is_supernode=False, pattern_participant=True, created_at=now,
    )
    subject_edge = GraphEdge(
        edge_id="EDGE-TESTX-SUBJ-PART", case_id="TESTX", source_node_id="NODE-TESTX-SUBJECT",
        target_node_id=participant.node_id, edge_kind="TRANSACTION", txn_count=1,
        total_amount_usd=1000.0, transaction_ids=["TXN-VISIBLE"],
        first_transaction_date=earliest, last_transaction_date=earliest, created_at=now,
    )
    registry = [CanonicalEntity(
        canonical_entity_id="CE-PART", canonical_name="Acme Corp", entity_type="CORPORATE",
        is_hsbc_customer=False, raw_name_variants=["ACME CORP"], match_confidence=1.0,
        created_at=now, last_updated_at=now,
    )]

    def _cust(cid, name):
        return template_cust.model_copy(update={
            "customer_id": cid, "full_name": name, "sanctions_flag": False,
            "pep_flag": False, "internal_watchlist_flag": False,
        })

    pre = template_txn.model_copy(update={
        "transaction_id": "TXN-PRE", "customer_id": "CUST-PRE", "cpy_name": "ACME CORP",
        "transaction_date": date(2025, 11, 15),  # pre-history slice (before earliest)
    })
    current = template_txn.model_copy(update={
        "transaction_id": "TXN-CUR", "customer_id": "CUST-CUR", "cpy_name": "ACME CORP",
        "transaction_date": date(2026, 2, 10),  # current window — must NOT be skipped
    })
    after_window = template_txn.model_copy(update={
        "transaction_id": "TXN-AFTER", "customer_id": "CUST-AFTER", "cpy_name": "ACME CORP",
        "transaction_date": date(2026, 5, 1),  # past window_end — excluded
    })
    custs = {"CUST-PRE": _cust("CUST-PRE", "Pre Ltd"), "CUST-CUR": _cust("CUST-CUR", "Current Ltd"),
             "CUST-AFTER": _cust("CUST-AFTER", "After Ltd")}

    nodes = [participant]
    expand_entity_history(
        "TESTX", [participant], "CUST-SUBJECTX", "NODE-TESTX-SUBJECT", registry, {},
        config.pattern_participant_extra_lookback_months, window_end, [subject_edge],
        lambda cid: [], lambda name: [pre, current, after_window] if name == "ACME CORP" else [],
        lambda cid: custs.get(cid), config.max_deep_expansion_nodes, nodes,
        {"CE-PART": participant}, now,
    )

    ext_labels = {n.label for n in nodes if "-EXT-CUST-" in n.node_id}
    assert ext_labels == {"Pre Ltd", "Current Ltd"}  # both pulled; After Ltd excluded
    assert all(n.hop == 2 for n in nodes if "-EXT-CUST-" in n.node_id)


def test_expand_entity_history_wires_participant_to_subject_leg(config):
    """The crux of the additive-window fix: a leg from an HSBC-customer participant back
    to the SUBJECT, recorded only under the participant's own customer_id (so absent from
    the subject's own window), is captured in the current period and wired to the EXISTING
    subject node — never a duplicate subject, never a dropped return leg."""
    now = datetime.now(timezone.utc)
    template_txn = repository.list_transactions_for_customer(repository.get_case(C002).customer_id)[0]
    template_cust = repository.get_customer(repository.get_case(C002).customer_id)

    earliest = date(2026, 1, 1)
    window_end = date(2026, 3, 31)
    participant = GraphNode(
        node_id="NODE-TESTY-CE-INT-CUSTB", case_id="TESTY", entity_type="COUNTERPARTY",
        canonical_entity_id="CE-INT-CUSTB", label="B Corp", hop=1, visibility_tier=1,
        is_supernode=False, pattern_participant=True, created_at=now,
    )
    subject_edge = GraphEdge(
        edge_id="EDGE-TESTY-SUBJ-PART", case_id="TESTY", source_node_id="NODE-TESTY-SUBJECT",
        target_node_id=participant.node_id, edge_kind="TRANSACTION", txn_count=1,
        total_amount_usd=1000.0, transaction_ids=["TXN-VISIBLE"],
        first_transaction_date=earliest, last_transaction_date=earliest, created_at=now,
    )
    registry = [CanonicalEntity(
        canonical_entity_id="CE-INT-CUSTB", canonical_name="B Corp", entity_type="INTERNAL_CUSTOMER",
        is_hsbc_customer=True, hsbc_customer_id="CUSTB", raw_name_variants=["B Corp"],
        match_confidence=1.0, created_at=now, last_updated_at=now,
    )]

    # A leg from B (CUSTB) to the subject (SUBJ), recorded under B, in the current window.
    b_to_subject = template_txn.model_copy(update={
        "transaction_id": "TXN-B-TO-SUBJ", "customer_id": "CUSTB", "debit_credit_indicator": "D",
        "cpy_name": "Subject Co", "cpy_is_hsbc_customer": True, "cpy_hsbc_customer_id": "SUBJ",
        "transaction_date": date(2026, 2, 15),
    })
    subject_cust = template_cust.model_copy(update={"customer_id": "SUBJ", "full_name": "Subject Co"})

    nodes = [participant]
    edges = [subject_edge]  # the helper appends any new edges to this list in place
    expand_entity_history(
        "TESTY", [participant], "SUBJ", "NODE-TESTY-SUBJECT", registry, {},
        config.pattern_participant_extra_lookback_months, window_end, edges,
        lambda cid: [b_to_subject] if cid == "CUSTB" else [],
        lambda name: [], lambda cid: subject_cust if cid == "SUBJ" else None,
        config.max_deep_expansion_nodes, nodes, {"CE-INT-CUSTB": participant}, now,
    )

    # No duplicate subject node was created for the routed leg...
    assert not any("-EXT-" in n.node_id for n in nodes)
    # ...and an edge now connects the participant to the existing subject node.
    assert any(
        e.source_node_id == participant.node_id and e.target_node_id == "NODE-TESTY-SUBJECT"
        for e in edges
    )
