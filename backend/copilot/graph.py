"""Conversational Copilot — a SEPARATE LangGraph from pipeline_graph. Invoked
on-demand per investigator query, after the pipeline graph has already run and
persisted its results. Reads only already-persisted collections
(case_network_summary, ai_recommendations, network_graph_nodes/edges, patterns) and
never re-enters pipeline_graph — answering a question must not re-run entity
consolidation or scoring, only read what was already decided.
"""
from __future__ import annotations

from typing import Optional, TypedDict

from langgraph.graph import END, StateGraph

from backend.datastore import repository
from backend.llm.client import DEFAULT_MODEL, get_openai_client


class CopilotState(TypedDict):
    case_id: str
    question: str
    context_text: Optional[str]
    answer: Optional[str]


def _build_context_text(case_id: str) -> str:
    case = repository.get_case(case_id)
    if case is None:
        return f"No case found with id {case_id}."
    customer = repository.get_customer(case.customer_id)
    summary = repository.get_case_network_summary(case_id)
    recommendation = repository.get_ai_recommendation_for_case(case_id)
    patterns = repository.list_patterns_for_case(case_id)
    nodes = repository.list_graph_nodes_for_case(case_id)
    edges = repository.list_graph_edges_for_case(case_id)

    lines = [
        f"Case {case.case_id} ({case.case_reference}), subject: {customer.full_name if customer else case.customer_id}",
        f"Case type: {case.case_type} / {case.case_subtype}, status: {case.case_status}",
        f"DRA trigger score: {case.dra_trigger_score} ({case.dra_trigger_score_band})",
    ]
    if summary:
        lines.append(
            f"Network signals: watchlist_hits={summary.watchlist_hit_count}, "
            f"circular_flow={summary.circular_flow_flag}, structuring={summary.structuring_flag}, "
            f"pass_through={summary.pass_through_flag}, mule_fan_in={summary.mule_fan_in_flag}, "
            f"cross_case={summary.cross_case_flag}"
        )
        lines.append(
            f"Graph: tier1_nodes={summary.tier1_node_count}, "
            f"tier2_supernodes={summary.tier2_supernode_count}, prior_case_links={summary.prior_case_link_count}, "
            f"cross_case_links={summary.cross_case_link_count}"
        )
    if recommendation:
        lines.append(
            f"AI decision: {recommendation.decision} (confidence {recommendation.confidence}, "
            f"AI risk score {recommendation.ai_risk_score}, overall risk {recommendation.overall_risk_level})"
        )
        lines.append(f"Executive summary: {recommendation.executive_summary}")
        for evidence in recommendation.key_evidence:
            lines.append(f"Evidence: {evidence}")
    for p in patterns:
        lines.append(f"Pattern {p.pattern_type} (weight {p.pattern_weight}): {p.description}")
    for n in nodes:
        lines.append(
            f"Node [{n.entity_type}] {n.label} hop={n.hop} tier={n.visibility_tier} "
            f"watchlist={n.watchlist_flags} pattern_participant={n.pattern_participant} "
            f"llm_risk_level={n.llm_risk_level}"
        )
    for e in edges:
        lines.append(
            f"Edge {e.source_node_id} -> {e.target_node_id} ({e.edge_kind}): {e.txn_count} txns, "
            f"${e.total_amount_usd:,.0f}, llm_risk_level={e.llm_risk_level}"
        )

    return "\n".join(lines)


def build_context_node(state: CopilotState) -> dict:
    return {"context_text": _build_context_text(state["case_id"])}


def _answer_via_openai(question: str, context_text: str) -> Optional[str]:
    client = get_openai_client()
    if client is None:
        return None
    try:
        prompt = (
            "You are an AML investigator's AI assistant. Answer the investigator's question "
            "using ONLY the case data below — do not invent facts, and do not recompute "
            "any score or decision, just report what was already found.\n\n"
            f"Case data:\n{context_text}\n\nQuestion: {question}"
        )
        response = client.chat.completions.create(
            model=DEFAULT_MODEL,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.2,
            max_tokens=400,
        )
        return response.choices[0].message.content
    except Exception:
        return None


def _answer_deterministic(question: str, context_text: str) -> str:
    return (
        f"No LLM configured — returning raw case context for your question ({question!r}):\n\n"
        f"{context_text}"
    )


def answer_node(state: CopilotState) -> dict:
    answer = _answer_via_openai(state["question"], state["context_text"] or "")
    if answer is None:
        answer = _answer_deterministic(state["question"], state["context_text"] or "")
    return {"answer": answer}


def build_copilot_graph():
    graph = StateGraph(CopilotState)
    graph.add_node("build_context", build_context_node)
    graph.add_node("answer", answer_node)
    graph.set_entry_point("build_context")
    graph.add_edge("build_context", "answer")
    graph.add_edge("answer", END)
    return graph.compile()


def ask(case_id: str, question: str) -> str:
    compiled = build_copilot_graph()
    result = compiled.invoke({"case_id": case_id, "question": question, "context_text": None, "answer": None})
    return result["answer"]
