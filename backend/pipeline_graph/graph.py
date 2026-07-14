"""The LangGraph StateGraph that IS the case-processing pipeline:

case_ingestion -> entity_consolidation -> counterparty_enrichment -> pattern_detection
-> network_construction -> network_intelligence_assembly -> [conditional] ai_risk_assessment
-> network_annotation -> [conditional] sar_filing

Pattern detection and network construction stay deterministic data-gathering
modules. network_intelligence_assembly bundles their output into one structured
CaseDossier (no LLM, no scoring — every field is a fact already produced upstream)
and persists the objective structural CaseNetworkSummary — this "registration"
portion always runs, for every case regardless of status, because it's what makes a
case discoverable by other cases' cross-case linkage.

ai_risk_assessment is the actual SAR/EDD/Dismiss decision: an LLM at temperature 0
given that dossier, or a deterministic fallback engine when no OPENAI_API_KEY is
configured — but it only runs for Open cases. A Closed case already has a final
investigator_decision on file; re-deciding it is neither meaningful nor worth the
LLM call, so the conditional edge after network_intelligence_assembly routes
straight to END for Closed cases, skipping ai_risk_assessment, network_annotation,
and sar_filing entirely. network_annotation (when it does run) loops the decision
back onto the persisted graph, flagging the specific entities/connections the
engine judged risky — additive on top of (never replacing) the pattern-participant
highlighting already on the graph.

This is a deliberate architectural choice over a plain function chain: the
conditional sar_filing edge (only fires when the recommendation is SAR) and uniform
audit-trail observability (wired once here via audit_hook.with_audit, rather than
each module remembering to call it) are both native to LangGraph's execution model.

This graph is entirely separate from copilot/graph.py, which reads already-persisted
results and never re-enters this pipeline. run_pipeline() does, as its very last
step, call copilot/indexing.py::index_case() to build the copilot's vector index for
this case — a one-way write into the copilot's own store, not a re-entry into the
copilot's own graph.
"""
from __future__ import annotations

from langgraph.graph import END, StateGraph

from backend.copilot.indexing import index_case
from backend.datastore.client import ensure_database_ready
from backend.models.pipeline_state import PipelineState
from backend.pipeline_graph import nodes
from backend.pipeline_graph.audit_hook import with_audit


def _route_after_dossier_assembly(state: PipelineState) -> str:
    # Closed cases already have a final investigator_decision on file — re-running
    # the AI decision engine for one is neither meaningful nor worth the LLM call.
    # Registration (everything up through network_intelligence_assembly) still runs
    # so the case stays discoverable for other cases' cross-case linkage.
    if state.get("case_status") == "Closed":
        return END
    return "ai_risk_assessment"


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
    graph.add_node(
        "network_intelligence_assembly",
        with_audit("network_intelligence_assembly", nodes.network_intelligence_assembly_node),
    )
    graph.add_node("ai_risk_assessment", with_audit("ai_risk_assessment", nodes.ai_risk_assessment_node))
    graph.add_node("network_annotation", with_audit("network_annotation", nodes.network_annotation_node))
    graph.add_node("sar_filing", with_audit("sar_filing", nodes.sar_filing_node))

    graph.set_entry_point("case_ingestion")
    graph.add_edge("case_ingestion", "entity_consolidation")
    graph.add_edge("entity_consolidation", "counterparty_enrichment")
    graph.add_edge("counterparty_enrichment", "pattern_detection")
    graph.add_edge("pattern_detection", "network_construction")
    graph.add_edge("network_construction", "network_intelligence_assembly")
    graph.add_conditional_edges(
        "network_intelligence_assembly", _route_after_dossier_assembly, {"ai_risk_assessment": "ai_risk_assessment", END: END},
    )
    graph.add_edge("ai_risk_assessment", "network_annotation")
    graph.add_conditional_edges(
        "network_annotation", _route_after_recommendation, {"sar_filing": "sar_filing", END: END},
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
        "case_status": "",
        "transactions": [],
        "correspondent_transactions": [],
        "canonical_entities": [],
        "enrichment": {},
        "patterns": [],
        "graph_nodes": [],
        "graph_edges": [],
        "network_summary": None,
        "case_dossier": None,
        "recommendation": None,
    }
    result = compiled.invoke(initial_state)
    # Builds the copilot's vector index for this case now, once, so answering an
    # investigator's question later never has to embed the whole case again — see
    # copilot/indexing.py. A no-op when no LLM is configured (TF-IDF fallback
    # retrieval needs nothing precomputed).
    index_case(case_id)
    return result
