"""ChunkEmbedding — populates `copilot_chunk_embeddings`, the AI Copilot's local
vector store. Written once per case by `backend/copilot/indexing.py`, called from
`pipeline_graph/graph.py::run_pipeline` right after the main case pipeline
finishes — never computed on the investigator's question-answering path. This is
what lets a copilot question only ever need to embed the question itself: the
case's own chunk vectors are already sitting in SQLite by the time anyone asks.
"""
from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel


class ChunkEmbedding(BaseModel):
    # f"{case_id}:{chunk_id}" — every collection in this datastore is keyed on
    # exactly one PRIMARY KEY column (see datastore/client.py::COLLECTION_MODELS),
    # so the natural (case_id, chunk_id) composite key is flattened into one string.
    embedding_id: str
    case_id: str
    chunk_id: str
    section: str
    # sha256 of the exact chunk set this vector was computed against (see
    # chunking.py::corpus_fingerprint) plus the embedding model used — together
    # these detect staleness by comparison (case re-run, model swapped) rather
    # than needing an explicit invalidation step.
    corpus_fingerprint: str
    model: str
    vector: list[float]
    created_at: datetime
