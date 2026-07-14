"""Retrieval step for the copilot's RAG pipeline: given an investigator's question
and a case's chunks (chunking.py), returns only the chunks relevant to that
question — instead of the previous behaviour of dumping every node, edge, pattern
and evidence line into the prompt on every question regardless of what was asked.

Two retrieval paths, mirroring the split already established for the AI Risk
Decision Engine (llm/client.py, ai_risk_assessment/assess.py):
- OpenAI embeddings + cosine similarity, when a client is configured. Chunk
  vectors are read from the local vector store (`copilot_chunk_embeddings`,
  written once per case by copilot/indexing.py when the main pipeline runs) —
  a question only ever needs to embed itself, one small request, never the whole
  case again. If no stored index exists yet for this case (or it's stale — the
  case changed since it was last indexed), falls back to embedding everything
  on the spot so retrieval still works, it's just not pre-warmed.
- A dependency-free TF-IDF + cosine similarity fallback, used when no API key is
  configured or every embeddings call fails. Keeps retrieval fully deterministic,
  offline, and free to test against — same rationale as run_fallback_assessment()
  — and is what backend/tests exercises, since tests must never hit OpenAI.
"""
from __future__ import annotations

import math
import re
import statistics
from collections import Counter
from typing import Optional

from backend.copilot.chunking import ALWAYS_INCLUDE_SECTIONS, Chunk, corpus_fingerprint
from backend.datastore import repository
from backend.llm.client import embed_texts

# Hard ceiling on how many chunks ever reach the answer step, regardless of how
# many score as relevant — a safety cap against runaway prompt size, not a target
# to fill. The actual chunk count for a given question is usually well under
# this; see _RELEVANCE_Z_FLOOR below for what actually does the trimming.
DEFAULT_TOP_K = 14

# A non-anchor chunk must score at least this many standard deviations above the
# mean of its own ranking pass to be considered relevant enough to include.
# Calibrated against real text-embedding-3-small cosine scores on this dataset's
# case chunks: unrelated short business-document text still clusters tightly
# (observed range ~0.18-0.45 with no natural absolute cutoff — everything in one
# case's chunk set shares enough vocabulary to look "somewhat related"), so a
# fixed absolute threshold picked for embeddings would be meaningless for
# TF-IDF's very different scale. Z-scoring against the batch's own mean/stdev
# adapts to whichever ranking method actually ran, and is what stops a generic
# question like "what is the current case?" from pulling in every node/edge/
# pattern chunk merely because the corpus was small enough to fit under
# DEFAULT_TOP_K — the anchors already answer that question completely; nothing
# else clears the bar because nothing else is actually about it.
_RELEVANCE_Z_FLOOR = 0.5

_TOKEN_RE = re.compile(r"[a-z0-9]+")


def _tokenize(text: str) -> list[str]:
    return _TOKEN_RE.findall(text.lower())


def _tfidf_vectors(documents: list[list[str]]) -> list["Counter[str]"]:
    doc_count = len(documents)
    document_frequency: "Counter[str]" = Counter()
    for tokens in documents:
        document_frequency.update(set(tokens))
    vectors: list["Counter[str]"] = []
    for tokens in documents:
        term_frequency = Counter(tokens)
        vector: dict[str, float] = {}
        for term, count in term_frequency.items():
            idf = math.log((doc_count + 1) / (document_frequency[term] + 1)) + 1.0
            vector[term] = count * idf
        vectors.append(Counter(vector))
    return vectors


def _cosine_sparse(a: "Counter[str]", b: "Counter[str]") -> float:
    if not a or not b:
        return 0.0
    dot = sum(weight * b.get(term, 0.0) for term, weight in a.items())
    norm_a = math.sqrt(sum(weight * weight for weight in a.values()))
    norm_b = math.sqrt(sum(weight * weight for weight in b.values()))
    if norm_a == 0 or norm_b == 0:
        return 0.0
    return dot / (norm_a * norm_b)


def _cosine_dense(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    norm_a = math.sqrt(sum(x * x for x in a))
    norm_b = math.sqrt(sum(y * y for y in b))
    if norm_a == 0 or norm_b == 0:
        return 0.0
    return dot / (norm_a * norm_b)


def _rank_tfidf(question: str, chunks: list[Chunk]) -> list[tuple[Chunk, float]]:
    documents = [_tokenize(c.text) for c in chunks] + [_tokenize(question)]
    vectors = _tfidf_vectors(documents)
    query_vector, chunk_vectors = vectors[-1], vectors[:-1]
    scored = [(c, _cosine_sparse(query_vector, v)) for c, v in zip(chunks, chunk_vectors)]
    scored.sort(key=lambda pair: pair[1], reverse=True)
    return scored


def _load_stored_vectors(case_id: Optional[str], chunks: list[Chunk], fingerprint: str) -> Optional[list[list[float]]]:
    """Reads this case's precomputed chunk vectors from copilot_chunk_embeddings
    (written by copilot/indexing.py::index_case() when the pipeline last ran),
    only trusting them if every current chunk has a stored vector computed from
    this exact chunk set — otherwise the case changed (or was never indexed) and
    the caller must fall back to embedding on the spot."""
    if not case_id:
        return None
    stored = repository.list_chunk_embeddings_for_case(case_id)
    if not stored:
        return None
    by_chunk_id = {e.chunk_id: e for e in stored}
    vectors: list[list[float]] = []
    for c in chunks:
        entry = by_chunk_id.get(c.chunk_id)
        if entry is None or entry.corpus_fingerprint != fingerprint:
            return None
        vectors.append(entry.vector)
    return vectors


def _rank_embeddings(
    client, question: str, chunks: list[Chunk], case_id: Optional[str]
) -> Optional[list[tuple[Chunk, float]]]:
    fingerprint = corpus_fingerprint(chunks)
    chunk_vectors = _load_stored_vectors(case_id, chunks, fingerprint)
    if chunk_vectors is not None:
        # Pre-indexed at pipeline-run time — only the new question needs
        # embedding, a small single-item request instead of re-embedding the
        # whole case.
        question_vectors = embed_texts(client, [question])
        if question_vectors is None:
            return None
        query_vector = question_vectors[0]
    else:
        # No usable stored index for this case (never indexed, or indexed under a
        # different chunk set) — embed everything now so retrieval still works.
        # Deliberately does not persist here: indexing only ever happens from
        # run_pipeline(), keeping "when does an OpenAI embeddings call happen"
        # predictable rather than an incidental side effect of a question.
        vectors = embed_texts(client, [c.text for c in chunks] + [question])
        if vectors is None:
            return None
        chunk_vectors, query_vector = vectors[:-1], vectors[-1]
    scored = [(c, _cosine_dense(query_vector, v)) for c, v in zip(chunks, chunk_vectors)]
    scored.sort(key=lambda pair: pair[1], reverse=True)
    return scored


def _select_relevant(
    ranked: list[tuple[Chunk, float]], all_chunks: list[Chunk], top_k: int
) -> list[Chunk]:
    """Always keeps the small case/summary/recommendation chunks (a handful of
    lines, cheap to include, and almost every question needs the decision context
    to make sense of anything else). Everything else must clear the batch's own
    relevance floor (_RELEVANCE_Z_FLOOR standard deviations above its mean score)
    to be included — being merely the "least irrelevant" chunk left in the budget
    is not good enough, unlike a plain top-k cut. Returns survivors in their
    original section order (case -> summary -> recommendation -> evidence ->
    alert -> pattern -> node -> edge -> sar), not score order, so the resulting
    context reads coherently rather than jumbled by relevance rank.
    """
    anchors = [c for c in all_chunks if c.section in ALWAYS_INCLUDE_SECTIONS]
    anchor_ids = {c.chunk_id for c in anchors}
    candidates = [(c, s) for c, s in ranked if c.chunk_id not in anchor_ids]
    if candidates:
        scores = [s for _, s in candidates]
        mean = statistics.fmean(scores)
        stdev = statistics.pstdev(scores)
        floor = mean + _RELEVANCE_Z_FLOOR * stdev if stdev > 0 else mean
        candidates = [(c, s) for c, s in candidates if s >= floor]
    remaining_budget = max(top_k - len(anchors), 0)
    picked_ids = {c.chunk_id for c, _ in candidates[:remaining_budget]}
    result_ids = anchor_ids | picked_ids
    return [c for c in all_chunks if c.chunk_id in result_ids]


def retrieve(
    client,
    question: str,
    chunks: list[Chunk],
    top_k: int = DEFAULT_TOP_K,
    case_id: Optional[str] = None,
) -> list[Chunk]:
    """Returns the chunks relevant to `question` — the case/summary/recommendation
    anchors plus whatever else clears the relevance floor, capped at top_k.
    Deliberately always ranks (no "corpus already fits under top_k, just return
    everything" shortcut): a small case with, say, 10 total chunks asked a
    narrow question should not get all 10 back just because they'd technically
    fit the budget. Embeddings-based when an OpenAI client is available and the
    call succeeds — using `case_id`'s pre-built vector index when one exists — a
    local TF-IDF fallback otherwise. Never raises, mirroring every other
    LLM-optional path in this codebase.
    """
    ranked = _rank_embeddings(client, question, chunks, case_id) if client is not None else None
    if ranked is None:
        ranked = _rank_tfidf(question, chunks)
    return _select_relevant(ranked, chunks, top_k)
