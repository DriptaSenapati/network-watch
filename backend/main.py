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
    yield


app = FastAPI(title="Counterparty Network Intelligence Engine", lifespan=lifespan)


class CopilotQuery(BaseModel):
    question: str


@app.post("/cases/{case_id}/run")
def run_case(case_id: str):
    if repository.get_case(case_id) is None:
        raise HTTPException(status_code=404, detail=f"Case not found: {case_id}")
    result = run_pipeline(case_id)
    return {
        "case_id": case_id,
        "band": result["network_summary"].band if result["network_summary"] else None,
        "composite_score": result["network_summary"].composite_score if result["network_summary"] else None,
        "decision": result["recommendation"].decision if result["recommendation"] else None,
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
