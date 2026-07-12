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
from backend.models.dossier import CaseDossier
from backend.models.enrichment import CounterpartyEnrichment
from backend.models.graph import GraphEdge, GraphNode
from backend.models.pattern import PatternRecord
from backend.models.scoring import AIRecommendation, CaseNetworkSummary


class PipelineState(TypedDict):
    case_id: str
    customer_id: str
    # Open / Closed / Pending — set once by case_ingestion. Drives the conditional
    # edge after network_intelligence_assembly: a Closed case skips the AI decision
    # entirely (it already has a final investigator_decision on file; re-deciding it
    # is neither meaningful nor worth the LLM call), while registration (entity
    # consolidation through dossier assembly) still runs so the case stays
    # discoverable for other cases' cross-case linkage.
    case_status: str
    transactions: list[Transaction]
    correspondent_transactions: list[CorrespondentTransaction]
    canonical_entities: list[CanonicalEntity]
    enrichment: dict[str, CounterpartyEnrichment]  # keyed by canonical_entity_id
    patterns: list[PatternRecord]
    graph_nodes: list[GraphNode]
    graph_edges: list[GraphEdge]
    network_summary: Optional[CaseNetworkSummary]
    case_dossier: Optional[CaseDossier]
    recommendation: Optional[AIRecommendation]
