"""Tests for the copilot's RAG pipeline (chunking.py + retrieval.py).

Runs the real pipeline once for a seeded case, but with OPENAI_API_KEY forced
unset for the duration of that run — regardless of what's configured in this
environment — so it always exercises the deterministic fallback engine and never
places a live LLM call. Retrieval is likewise always exercised with an explicit
client (None, or a fake stub that never leaves the process) rather than through
ask()/build_context_node(), which read OPENAI_API_KEY from the ambient
environment and would pick a real key back up once this module's fixture restores
it. Never call ask() or build_context_node() from this file.
"""
from __future__ import annotations

import os

import pytest

from backend.copilot import indexing
from backend.copilot.chunking import Chunk, build_case_chunks, corpus_fingerprint
from backend.copilot.indexing import index_case
from backend.copilot.retrieval import DEFAULT_TOP_K, retrieve
from backend.datastore import repository
from backend.llm.client import embed_texts
from backend.pipeline_graph.graph import run_pipeline
from backend.seed import main as seed_main

C002 = "CASE-2026-00422"


@pytest.fixture(scope="module", autouse=True)
def seeded_and_pipeline_run_offline():
    repository.clear_runtime_collections()
    seed_main()
    saved_key = os.environ.pop("OPENAI_API_KEY", None)
    try:
        run_pipeline(C002)
    finally:
        if saved_key is not None:
            os.environ["OPENAI_API_KEY"] = saved_key


# ---------------------------------------------------------------------------
# chunking.py
# ---------------------------------------------------------------------------


def test_build_case_chunks_covers_expected_sections():
    chunks = build_case_chunks(C002)
    sections = {c.section for c in chunks}
    assert {"case", "summary", "recommendation", "evidence", "pattern", "node", "edge"} <= sections
    # A sar_filing chunk only exists when the engine actually decides SAR — per
    # CLAUDE.md's calibration table, C002 must never land on Dismiss, but the
    # exact SAR/EDD split on the fallback path is not something to assert on.
    recommendation = repository.get_ai_recommendation_for_case(C002)
    assert recommendation is not None and recommendation.decision != "Dismiss"
    if recommendation.decision == "SAR":
        assert "sar" in sections


def test_build_case_chunks_ids_are_unique():
    chunks = build_case_chunks(C002)
    ids = [c.chunk_id for c in chunks]
    assert len(ids) == len(set(ids))


def test_build_case_chunks_missing_case_returns_single_chunk():
    chunks = build_case_chunks("CASE-DOES-NOT-EXIST")
    assert len(chunks) == 1
    assert chunks[0].section == "case"


# ---------------------------------------------------------------------------
# retrieval.py — TF-IDF fallback path (client=None)
# ---------------------------------------------------------------------------


def test_retrieve_returns_everything_when_under_budget():
    chunks = [Chunk("a", "node", "Alpha entity"), Chunk("b", "node", "Beta entity")]
    result = retrieve(None, "anything", chunks, top_k=5)
    assert result == chunks


def test_retrieve_always_keeps_anchor_sections_even_when_irrelevant():
    chunks = (
        [
            Chunk("case", "case", "Case ABC subject Jane Doe"),
            Chunk("summary", "summary", "Network signals summary"),
            Chunk("recommendation", "recommendation", "AI decision EDD"),
        ]
        + [Chunk(f"node-{i}", "node", f"Entity number {i} unrelated filler text") for i in range(20)]
    )
    result = retrieve(None, "zzz nonsense query matching absolutely nothing here", chunks, top_k=5)
    result_sections = {c.section for c in result}
    assert {"case", "summary", "recommendation"} <= result_sections
    assert len(result) == 5


def test_retrieve_tfidf_prioritizes_the_chunk_the_question_is_about():
    chunks = build_case_chunks(C002)
    assert len(chunks) > 14, "C002 should have enough chunks to exercise truncation"
    pattern_chunks = [c for c in chunks if c.section == "pattern"]
    assert pattern_chunks
    target = pattern_chunks[0]
    distinctive_word = max((w.strip(".,()") for w in target.text.split()), key=len)
    question = f"What can you tell me about {distinctive_word}?"
    result = retrieve(None, question, chunks, top_k=8)
    assert len(result) <= 8
    assert target.chunk_id in {c.chunk_id for c in result}


# ---------------------------------------------------------------------------
# retrieval.py / llm/client.py — embeddings path, via an in-process fake client
# (never a real network call)
# ---------------------------------------------------------------------------


class _FakeEmbeddingItem:
    def __init__(self, vector: list[float]):
        self.embedding = vector


class _FakeEmbeddingResponse:
    def __init__(self, vectors: list[list[float]]):
        self.data = [_FakeEmbeddingItem(v) for v in vectors]


class _FakeEmbeddingsClient:
    def __init__(self, vectors: list[list[float]] | None = None, raise_error: bool = False):
        self._vectors = vectors
        self._raise_error = raise_error
        self.embeddings = self
        self.calls: list[list[str]] = []

    def create(self, model: str, input: list[str]):
        self.calls.append(list(input))
        if self._raise_error:
            raise RuntimeError("simulated embeddings API failure")
        if self._vectors is not None:
            return _FakeEmbeddingResponse(self._vectors)
        # Dynamic mode: one distinct vector per input text, sized to match — used
        # by tests that only care about call shape (how many texts got embedded),
        # not the resulting ranking.
        return _FakeEmbeddingResponse([[float(i + 1), 0.0] for i in range(len(input))])


def test_embed_texts_returns_none_on_failure():
    client = _FakeEmbeddingsClient(raise_error=True)
    assert embed_texts(client, ["a", "b"]) is None


def test_embed_texts_returns_vectors_on_success():
    client = _FakeEmbeddingsClient(vectors=[[0.1, 0.2], [0.3, 0.4]])
    assert embed_texts(client, ["a", "b"]) == [[0.1, 0.2], [0.3, 0.4]]


def test_retrieve_embeddings_relevance_floor_rejects_noise_level_matches():
    # Mirrors what was actually observed on a live case: one chunk clearly on-topic
    # (near-identical direction to the question) and several tightly-clustered
    # chunks that are only vaguely related (same rough "topic neighbourhood" but a
    # visibly different direction) — the floor should keep the former and drop the
    # latter instead of padding the response up to top_k just because there was
    # room in the budget.
    chunks = [Chunk("n0", "node", "on-topic")] + [
        Chunk(f"n{i}", "node", "noise") for i in range(1, 6)
    ]
    vectors = [[0.95, 0.05]] + [[0.5, 0.6]] * 5 + [[1.0, 0.0]]  # last = question
    client = _FakeEmbeddingsClient(vectors=vectors)
    result = retrieve(client, "question", chunks, top_k=6)
    result_ids = {c.chunk_id for c in result}
    assert result_ids == {"n0"}


def test_retrieve_uses_embeddings_when_client_available():
    chunks = [Chunk("a", "node", "alpha"), Chunk("b", "node", "beta"), Chunk("c", "node", "gamma")]
    # One vector per chunk, then one for the question (last) — "a" is nearly
    # identical to the question vector, "b"/"c" are not.
    vectors = [[1.0, 0.0], [0.0, 1.0], [0.0, 0.0], [0.9, 0.1]]
    client = _FakeEmbeddingsClient(vectors=vectors)
    result = retrieve(client, "question", chunks, top_k=1)
    assert result[0].chunk_id == "a"


def test_retrieve_falls_back_to_tfidf_when_embeddings_call_fails():
    chunks = [Chunk(f"n{i}", "node", f"filler {i}") for i in range(20)]
    client = _FakeEmbeddingsClient(raise_error=True)
    result = retrieve(client, "filler 3", chunks, top_k=5)
    result_ids = {c.chunk_id for c in result}
    assert "n3" in result_ids  # the one chunk whose text exactly matches the query
    # The relevance floor should reject the other 19 near-identical-looking-but-
    # irrelevant filler chunks rather than padding the response up to top_k just
    # because there was budget room for them.
    assert len(result) < 5


# ---------------------------------------------------------------------------
# copilot/indexing.py — the local vector store built at pipeline-run time
# ---------------------------------------------------------------------------


def test_index_case_is_noop_without_llm_configured(monkeypatch):
    monkeypatch.setattr(indexing, "get_openai_client", lambda: None)
    repository.delete_chunk_embeddings_for_case(C002)
    assert index_case(C002) is False
    assert repository.list_chunk_embeddings_for_case(C002) == []


def test_index_case_is_noop_when_embeddings_call_fails():
    repository.delete_chunk_embeddings_for_case(C002)
    client = _FakeEmbeddingsClient(raise_error=True)
    assert index_case(C002, client=client) is False
    assert repository.list_chunk_embeddings_for_case(C002) == []


def test_index_case_persists_one_vector_per_chunk():
    chunks = build_case_chunks(C002)
    client = _FakeEmbeddingsClient()
    assert index_case(C002, client=client) is True
    stored = repository.list_chunk_embeddings_for_case(C002)
    assert {e.chunk_id for e in stored} == {c.chunk_id for c in chunks}
    fingerprint = corpus_fingerprint(chunks)
    assert all(e.corpus_fingerprint == fingerprint for e in stored)


def test_retrieve_uses_persisted_index_and_only_embeds_the_question():
    chunks = build_case_chunks(C002)
    assert len(chunks) > DEFAULT_TOP_K, "C002 should have enough chunks to exercise the indexed path"
    index_case(C002, client=_FakeEmbeddingsClient())

    query_client = _FakeEmbeddingsClient()
    result = retrieve(query_client, "some investigator question", chunks, top_k=8, case_id=C002)
    assert len(result) == 8
    assert len(query_client.calls) == 1
    assert len(query_client.calls[0]) == 1  # only the question was embedded, not the corpus


def test_retrieve_falls_back_to_embedding_everything_when_index_is_stale():
    chunks = build_case_chunks(C002)
    index_case(C002, client=_FakeEmbeddingsClient())
    stale_chunks = chunks + [Chunk("brand-new-chunk", "node", "something the index has never seen")]

    query_client = _FakeEmbeddingsClient()
    retrieve(query_client, "some investigator question", stale_chunks, top_k=8, case_id=C002)
    assert len(query_client.calls) == 1
    assert len(query_client.calls[0]) == len(stale_chunks) + 1  # corpus + question, re-embedded on the spot
