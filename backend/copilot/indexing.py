"""Builds and persists the AI Copilot's per-case vector index into SQLite
(`copilot_chunk_embeddings`) — run once per case, right after the main pipeline
finishes (see pipeline_graph/graph.py::run_pipeline), never on the question-
answering path. retrieval.py then only ever has to embed the investigator's
question itself; the case's own chunk vectors are already on disk.

Deliberately a plain function called from run_pipeline(), not a pipeline_graph
node: it needs to run for every case regardless of which conditional branch the
decision graph took (Closed cases skip ai_risk_assessment entirely; only SAR
decisions reach sar_filing), and it reads back whatever ended up persisted rather
than depending on PipelineState, so a single call after the graph finishes covers
every path correctly without reshaping the graph's conditional edges.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from backend.copilot.chunking import build_case_chunks, corpus_fingerprint
from backend.datastore import repository
from backend.llm.client import EMBEDDING_MODEL, embed_texts, get_openai_client
from backend.models.copilot import ChunkEmbedding


def index_case(case_id: str, client: Optional[object] = None) -> bool:
    """Embeds and persists every retrievable chunk for `case_id`. Returns whether
    it actually indexed anything. A no-op (returns False) when no OpenAI client is
    configured or the embeddings call fails — retrieval.py's TF-IDF fallback needs
    no precomputed index, so a missing/failed index never breaks the copilot, it
    just means that path answers from local lexical search instead of embeddings.

    `client` is normally left as None (resolved via get_openai_client()); accepting
    one explicitly only exists so tests can inject a fake client instead of
    reading whatever OPENAI_API_KEY happens to be set in the environment.
    """
    resolved_client = client if client is not None else get_openai_client()
    if resolved_client is None:
        return False
    chunks = build_case_chunks(case_id)
    if not chunks:
        return False
    vectors = embed_texts(resolved_client, [c.text for c in chunks])
    if vectors is None:
        return False
    fingerprint = corpus_fingerprint(chunks)
    now = datetime.now(timezone.utc)
    repository.delete_chunk_embeddings_for_case(case_id)
    for chunk, vector in zip(chunks, vectors):
        repository.upsert_chunk_embedding(
            ChunkEmbedding(
                embedding_id=f"{case_id}:{chunk.chunk_id}",
                case_id=case_id,
                chunk_id=chunk.chunk_id,
                section=chunk.section,
                corpus_fingerprint=fingerprint,
                model=EMBEDDING_MODEL,
                vector=vector,
                created_at=now,
            )
        )
    return True
