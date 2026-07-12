"""PipelineState — the shared state object passed between pipeline_graph nodes.

Each node reads only the state keys it needs and writes only the keys it owns —
same discipline as MongoDB collection ownership. A node's actual persistence
side-effect still goes through datastore/repository.py; this TypedDict is the
in-memory working data for one pipeline run, not a replacement for MongoDB.
"""
from __future__ import annotations

from typing import Optional, TypedDict

from backend.models.base import CorrespondentTransaction, Transaction
from backend.models.canonical_entity import CanonicalEntity
from backend.models.enrichment import CounterpartyEnrichment
from backend.models.graph import GraphEdge, GraphNode
from backend.models.pattern import PatternRecord
from backend.models.scoring import AIRecommendation, CaseNetworkSummary, ScoreBreakdown


class PipelineState(TypedDict):
    case_id: str
    customer_id: str
    transactions: list[Transaction]
    correspondent_transactions: list[CorrespondentTransaction]
    canonical_entities: list[CanonicalEntity]
    enrichment: dict[str, CounterpartyEnrichment]  # keyed by canonical_entity_id
    patterns: list[PatternRecord]
    graph_nodes: list[GraphNode]
    graph_edges: list[GraphEdge]
    network_summary: Optional[CaseNetworkSummary]
    score_breakdown: Optional[ScoreBreakdown]
    recommendation: Optional[AIRecommendation]
