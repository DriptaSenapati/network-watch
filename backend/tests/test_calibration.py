"""The `make calibrate` target: seed -> run the full pipeline end-to-end on both
seeded demo cases -> assert band + structural facts.

Per CLAUDE.md: the composite score is NEVER asserted directly — only the band
(SAR / Dismiss) and the structural facts the two cases were built to demonstrate.
Thresholds live only in scoring_config.yaml; asserting a specific composite number
here would invite tuning the config to hit a number instead of trusting the formula.
The live computed score is printed (not asserted) so it's visible while iterating.

Runs against the local SQLite datastore (SQLITE_DB_PATH in .env, or the project-root
default) — this is an integration test against the actual pipeline, not a mocked
unit test.
"""
from __future__ import annotations

import pytest

from backend.datastore import repository
from backend.pipeline_graph.graph import run_pipeline
from backend.seed import main as seed_main

C002 = "CASE-2026-00422"
C010 = "CASE-2026-00440"


@pytest.fixture(scope="module", autouse=True)
def seeded_database():
    seed_main()


def test_c002_lands_sar_via_corroborated_circular_flow(capsys):
    result = run_pipeline(C002)
    summary = result["network_summary"]
    breakdown = result["score_breakdown"]

    with capsys.disabled():
        print(f"\n[calibrate] {C002} composite_score={summary.composite_score:.2f} band={summary.band}")

    assert summary.band == "SAR"

    patterns = repository.list_patterns_for_case(C002)
    circular_flow = [p for p in patterns if p.pattern_type == "CIRCULAR_FLOW"]
    assert len(circular_flow) == 1, "expected exactly one CIRCULAR_FLOW pattern"
    assert circular_flow[0].dra_corroborated, "the circular flow must be DRA-corroborated"
    # 3-leg cycle: 2 real transactions (subject->Crestline, Bluepeak->subject) + 1
    # correspondent leg (Crestline->Bluepeak), only visible via correspondent banking data.
    assert len(circular_flow[0].transaction_ids) == 2, "expected 2 real transaction legs"
    assert len(circular_flow[0].correspondent_txn_ids) == 1, "expected 1 correspondent leg closing the cycle"

    entities = repository.list_canonical_entities()
    crestline_entities = [
        e for e in entities
        if any("crestline" in v.lower() for v in e.raw_name_variants)
    ]
    assert len(crestline_entities) == 1, (
        "Crestline Global FZE / CRESTLINE GLBL FZE LLC must resolve to exactly one "
        "canonical entity"
    )
    assert len(crestline_entities[0].raw_name_variants) == 2

    assert breakdown.band == "SAR"


def test_c010_dismisses_with_clean_supernode(capsys):
    result = run_pipeline(C010)
    summary = result["network_summary"]

    with capsys.disabled():
        print(f"[calibrate] {C010} composite_score={summary.composite_score:.2f} band={summary.band}")

    assert summary.band == "Dismiss"

    patterns = repository.list_patterns_for_case(C010)
    assert patterns == [], "C010 must have zero detected patterns"

    assert summary.watchlist_hit_count == 0

    nodes = repository.list_graph_nodes_for_case(C010)
    supernodes = [n for n in nodes if n.is_supernode]
    assert len(supernodes) == 1, "expected exactly one collapsed supernode"
    assert supernodes[0].supernode_member_count == 240
