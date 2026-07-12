"""The LangGraph StateGraph that IS the case-processing pipeline:

case_ingestion -> entity_consolidation -> counterparty_enrichment -> pattern_detection
-> network_construction -> risk_scoring -> ai_recommendation -> [conditional] sar_filing

This is a deliberate architectural choice over a plain function chain: the
conditional sar_filing edge (only fires when the recommendation is SAR) and uniform
audit-trail observability (wired once here via audit_hook.with_audit, rather than
each module remembering to call it) are both native to LangGraph's execution model.

This graph is entirely separate from copilot/graph.py, which reads already-persisted
results and never re-enters this pipeline.
"""
from __future__ import annotations

from langgraph.graph import END, StateGraph

from backend.datastore.client import ensure_database_ready
from backend.models.pipeline_state import PipelineState
from backend.pipeline_graph import nodes
from backend.pipeline_graph.audit_hook import with_audit


def _route_after_recommendation(state: PipelineState) -> str:
    recommendation = state.get("recommendation")
    if recommendation is not None and recommendation.decision == "SAR":
        return "sar_filing"
    return END


def build_pipeline_graph():
    graph = StateGraph(PipelineState)

    graph.add_node("case_ingestion", with_audit("case_ingestion", nodes.case_ingestion_node))
    graph.add_node("entity_consolidation", with_audit("entity_consolidation", nodes.entity_consolidation_node))
    graph.add_node("counterparty_enrichment", with_audit("counterparty_enrichment", nodes.counterparty_enrichment_node))
    graph.add_node("pattern_detection", with_audit("pattern_detection", nodes.pattern_detection_node))
    graph.add_node("network_construction", with_audit("network_construction", nodes.network_construction_node))
    graph.add_node("risk_scoring", with_audit("risk_scoring", nodes.risk_scoring_node))
    graph.add_node("ai_recommendation", with_audit("ai_recommendation", nodes.ai_recommendation_node))
    graph.add_node("sar_filing", with_audit("sar_filing", nodes.sar_filing_node))

    graph.set_entry_point("case_ingestion")
    graph.add_edge("case_ingestion", "entity_consolidation")
    graph.add_edge("entity_consolidation", "counterparty_enrichment")
    graph.add_edge("counterparty_enrichment", "pattern_detection")
    graph.add_edge("pattern_detection", "network_construction")
    graph.add_edge("network_construction", "risk_scoring")
    graph.add_edge("risk_scoring", "ai_recommendation")
    graph.add_conditional_edges(
        "ai_recommendation", _route_after_recommendation, {"sar_filing": "sar_filing", END: END},
    )
    graph.add_edge("sar_filing", END)

    return graph.compile()


def run_pipeline(case_id: str) -> PipelineState:
    # Self-heals the local datastore when the pipeline is invoked directly
    # (bypassing the API's startup hook) — e.g. a one-off script or a fresh
    # checkout where no one has run `make seed` yet.
    ensure_database_ready()
    compiled = build_pipeline_graph()
    initial_state: PipelineState = {
        "case_id": case_id,
        "customer_id": "",
        "transactions": [],
        "correspondent_transactions": [],
        "canonical_entities": [],
        "enrichment": {},
        "patterns": [],
        "graph_nodes": [],
        "graph_edges": [],
        "network_summary": None,
        "score_breakdown": None,
        "recommendation": None,
    }
    return compiled.invoke(initial_state)
