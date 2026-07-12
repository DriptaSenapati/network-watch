"""GraphNode / GraphEdge — populate `network_graph_nodes` and `network_graph_edges`.

Downstream impact: consumed by the AI Risk Decision Engine (network_intelligence
dossier assembly reads hop distance, tier, watchlist flags, and edge transfer
windows directly off these), the Copilot (network queries), and the API layer
(graph rendering — tier flags let the client collapse/expand supernodes without
a refetch).
"""
from __future__ import annotations

from datetime import date, datetime
from typing import Optional

from pydantic import BaseModel


class GraphNode(BaseModel):
    node_id: str
    case_id: str
    entity_type: str  # SUBJECT / COUNTERPARTY / PRIOR_CASE / SUPERNODE
    canonical_entity_id: Optional[str] = None  # None for PRIOR_CASE / SUPERNODE
    prior_case_id: Optional[str] = None  # set only when entity_type == PRIOR_CASE
    # PRIOR_CASE only: "subject" (this case's own subject has prior history) or
    # "network" (a different case's subject, linked only via a shared counterparty
    # entity — the cross-case link). linked_entity_node_id is which node in *this*
    # case's own graph the link is actually about (the subject for subject-level
    # links, the specific shared counterparty for network-level links) — the AI
    # Risk Decision Engine's dossier assembly reads this back to attribute the link
    # to the right entity instead of always folding it onto the subject.
    linkage_level: Optional[str] = None
    linked_entity_node_id: Optional[str] = None
    label: str
    hop: int  # 0 = subject, 1 = hop-1, 2 = hop-2
    visibility_tier: int  # 1 = always visible, 2 = collapsed supernode
    is_supernode: bool
    supernode_member_count: Optional[int] = None
    supernode_aggregate_amount_usd: Optional[float] = None
    # Last-assessed numeric risk (0-100) for this entity, if any decision engine
    # (LLM or fallback) produced one — set by network_annotation after ai_risk_
    # assessment runs. Not a prior-case-points field anymore; PRIOR_CASE nodes carry
    # factual metadata only (see linkage_level/linked_entity_node_id above) unless
    # the LLM itself flags them risky.
    risk_score: Optional[float] = None
    watchlist_flags: list[str] = []
    pattern_participant: bool = False
    # Set by network_annotation from the AI Risk Decision Engine's structured
    # output — additive on top of pattern_participant, never replacing it.
    llm_risk_level: Optional[str] = None  # High / Medium / Low
    llm_rationale: Optional[str] = None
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
    # The "transfer window" — first/last date among the underlying transactions/
    # correspondent legs this edge aggregates. Computed once here at network
    # construction time so the AI Risk Decision Engine's dossier can read it
    # directly instead of re-joining transactions.
    first_transaction_date: Optional[date] = None
    last_transaction_date: Optional[date] = None
    llm_risk_level: Optional[str] = None  # High / Medium / Low
    llm_rationale: Optional[str] = None
    created_at: datetime
