"""Thin API wiring layer — routes/entrypoint only, no business logic. Every route
just calls pipeline_graph, copilot, or datastore/repository directly and returns
the result; all decisions live in modules/*.
"""
from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from backend.copilot.graph import ask as copilot_ask
from backend.datastore import repository
from backend.datastore.client import ensure_database_ready
from backend.pipeline_graph.graph import run_pipeline


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Self-bootstrapping local datastore: create the SQLite file + schema if it
    # doesn't exist yet, and seed the base collections from data/*.xlsx if the
    # file exists but is empty — so `make run` works on a clean checkout with no
    # separate setup step.
    ensure_database_ready()
    _run_pipeline_for_closed_cases()
    yield


def _run_pipeline_for_closed_cases() -> None:
    # Closed cases never get run from the UI (the "Run"/"Re-run" action there is
    # gated to open cases only — see CaseQueueView.tsx), so their canonical
    # entities / network graph would otherwise never exist on disk. Pre-computing
    # them at startup matters beyond just having something to show: cross-case
    # linkage (network_level_links) can only discover a shared canonical entity in
    # a prior case's *already-persisted* network, so a closed case's pipeline must
    # have run at least once before any later case can find it. Sorted by
    # case_open_date (list_cases' ordering) so older closed cases seed the
    # registry before newer ones might depend on them.
    for case in repository.list_cases(status="Closed"):
        try:
            run_pipeline(case.case_id)
        except Exception as exc:  # noqa: BLE001 — one bad case must not block server startup
            print(f"Startup pipeline run failed for closed case {case.case_id}: {exc}")


app = FastAPI(title="Counterparty Network Intelligence Engine", lifespan=lifespan)


class CopilotQuery(BaseModel):
    question: str


@app.post("/cases/{case_id}/run")
def run_case(case_id: str):
    if repository.get_case(case_id) is None:
        raise HTTPException(status_code=404, detail=f"Case not found: {case_id}")
    result = run_pipeline(case_id)
    recommendation = result["recommendation"]
    return {
        "case_id": case_id,
        "decision": recommendation.decision if recommendation else None,
        "confidence": recommendation.confidence if recommendation else None,
        "ai_risk_score": recommendation.ai_risk_score if recommendation else None,
    }


@app.get("/cases/{case_id}/network")
def get_network(case_id: str):
    nodes = repository.list_graph_nodes_for_case(case_id)
    edges = repository.list_graph_edges_for_case(case_id)
    if not nodes:
        raise HTTPException(status_code=404, detail=f"No network built yet for case: {case_id}")
    return {"nodes": nodes, "edges": edges}


@app.get("/cases/{case_id}/summary")
def get_summary(case_id: str):
    summary = repository.get_case_network_summary(case_id)
    if summary is None:
        raise HTTPException(status_code=404, detail=f"No score computed yet for case: {case_id}")
    return summary


@app.get("/cases/{case_id}/recommendation")
def get_recommendation(case_id: str):
    recommendation = repository.get_ai_recommendation_for_case(case_id)
    if recommendation is None:
        raise HTTPException(status_code=404, detail=f"No recommendation yet for case: {case_id}")
    return recommendation


@app.get("/cases/{case_id}/patterns")
def get_patterns(case_id: str):
    return repository.list_patterns_for_case(case_id)


@app.post("/cases/{case_id}/copilot")
def query_copilot(case_id: str, query: CopilotQuery):
    if repository.get_case(case_id) is None:
        raise HTTPException(status_code=404, detail=f"Case not found: {case_id}")
    answer = copilot_ask(case_id, query.question)
    return {"case_id": case_id, "question": query.question, "answer": answer}
