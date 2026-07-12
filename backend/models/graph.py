"""GraphNode / GraphEdge — populate `network_graph_nodes` and `network_graph_edges`.

Downstream impact: consumed by Risk Scoring (hop distance, tier, watchlist flags
feed the contribution formula), the Copilot (network queries), and the API layer
(graph rendering — tier flags let the client collapse/expand supernodes without
a refetch).
"""
from __future__ import annotations

from datetime import datetime
from typing import Optional

from pydantic import BaseModel


class GraphNode(BaseModel):
    node_id: str
    case_id: str
    entity_type: str  # SUBJECT / COUNTERPARTY / PRIOR_CASE / SUPERNODE
    canonical_entity_id: Optional[str] = None  # None for PRIOR_CASE / SUPERNODE
    prior_case_id: Optional[str] = None  # set only when entity_type == PRIOR_CASE
    label: str
    hop: int  # 0 = subject, 1 = hop-1, 2 = hop-2
    visibility_tier: int  # 1 = always visible, 2 = collapsed supernode
    is_supernode: bool
    supernode_member_count: Optional[int] = None
    supernode_aggregate_amount_usd: Optional[float] = None
    risk_score: Optional[float] = None
    watchlist_flags: list[str] = []
    pattern_participant: bool = False
    created_at: datetime


class GraphEdge(BaseModel):
    edge_id: str
    case_id: str
    source_node_id: str
    target_node_id: str
    edge_kind: str  # TRANSACTION / KYC_LINK / WATCHLIST_LINK / PRIOR_CASE_LINK / CORRESPONDENT_LEG
    txn_count: int = 0
    total_amount_usd: float = 0.0
    transaction_ids: list[str] = []
    # Populated instead of transaction_ids for CORRESPONDENT_LEG edges — a
    # correspondent_txn_id is not a transaction_id and must never be conflated with
    # one (downstream code treats transaction_ids as a literal FK into `transactions`).
    correspondent_txn_ids: list[str] = []
    created_at: datetime
