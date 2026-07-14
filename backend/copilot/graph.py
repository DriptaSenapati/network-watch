"""Conversational Copilot — a SEPARATE LangGraph from pipeline_graph. Invoked
on-demand per investigator query, after the pipeline graph has already run and
persisted its results. Reads only already-persisted collections
(case_network_summary, ai_recommendations, network_graph_nodes/edges, patterns) and
never re-enters pipeline_graph — answering a question must not re-run entity
consolidation or scoring, only read what was already decided.

Context assembly is a RAG pipeline, not a fixed dump: chunking.py splits a case's
persisted data into small per-fact chunks, retrieval.py ranks and selects only the
chunks relevant to the investigator's specific question, and only that subset is
what the answer step ever sees. Embeddings-based ranking reads chunk vectors from
the local vector store (copilot_chunk_embeddings) that indexing.py already built
when the pipeline last ran for this case — a question only ever costs one small
embeddings call for itself, never a re-embed of the whole case — falling back to a
local TF-IDF ranking when no OpenAI client is available or no index exists yet.
This keeps the prompt scoped to the question instead of growing without bound as a
case's network grows, and lets the deterministic fallback answer stay genuinely
about the question too, not just a raw data dump.
"""
from __future__ import annotations

from typing import Optional, TypedDict

from langgraph.graph import END, StateGraph

from backend.copilot.chunking import build_case_chunks
from backend.copilot.retrieval import retrieve
from backend.llm.client import DEFAULT_MODEL, get_openai_client


class CopilotState(TypedDict):
    case_id: str
    question: str
    context_text: Optional[str]
    answer: Optional[str]


def build_context_node(state: CopilotState) -> dict:
    case_id = state["case_id"]
    chunks = build_case_chunks(case_id)
    client = get_openai_client()
    selected = retrieve(client, state["question"], chunks, case_id=case_id)
    return {"context_text": "\n".join(c.text for c in selected)}


def _answer_via_openai(client, question: str, context_text: str) -> Optional[str]:
    try:
        prompt = (
            "You are an AML investigator's AI assistant. Answer the investigator's question "
            "using ONLY the case facts below — do not invent facts, and do not recompute "
            "any score or decision, just report what was already found. These facts were "
            "retrieved as the ones most relevant to this specific question, out of a larger "
            "case record — if something the question asks about genuinely isn't among them, "
            "say so rather than guessing.\n\n"
            f"Retrieved case facts:\n{context_text}\n\nQuestion: {question}"
        )
        # GPT-5-family models reject an explicit temperature (only run at their
        # default) and use max_completion_tokens instead of the legacy max_tokens —
        # same quirk complete_structured() already handles for the risk-decision
        # call; mirrored here since this is a plain (non-structured-output) call.
        kwargs: dict = {"max_completion_tokens": 600}
        if not DEFAULT_MODEL.startswith("gpt-5"):
            kwargs["temperature"] = 0.2
        response = client.chat.completions.create(
            model=DEFAULT_MODEL,
            messages=[{"role": "user", "content": prompt}],
            **kwargs,
        )
        return response.choices[0].message.content
    except Exception:
        return None


def _answer_deterministic(question: str, context_text: str, *, llm_configured: bool) -> str:
    # Distinguishes "no API key at all" from "a client exists but the call failed"
    # (rate limit, transient API error, etc.) — conflating the two into one "No LLM
    # configured" message hides a real, fixable failure behind a wrong diagnosis.
    prefix = (
        "No LLM configured — returning the retrieved case facts for your question"
        if not llm_configured else
        "AI assistant call failed — returning the retrieved case facts for your question"
    )
    return f"{prefix} ({question!r}):\n\n{context_text}"


def answer_node(state: CopilotState) -> dict:
    context_text = state["context_text"] or ""
    client = get_openai_client()
    answer = _answer_via_openai(client, state["question"], context_text) if client is not None else None
    if answer is None:
        answer = _answer_deterministic(state["question"], context_text, llm_configured=client is not None)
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
