"""CaseDossier — the deterministic, structured bundle handed to the AI Risk
Decision Engine (LLM or fallback). Assembled once per pipeline run by
`backend/modules/network_intelligence/assemble.py`, never persisted as its own
collection — its full JSON is instead written into the audit trail entry for the
`network_intelligence_assembly` node, which is the durable "what exactly was shown
to the model" record.

No scoring, no opinions live here — every field is a fact already produced by an
upstream module (enrichment, pattern detection, network construction, case
ingestion). The decision engine is the first place in the pipeline allowed to judge
what any of it means. Every individually-visible entity carries its own transaction
line items (not just aggregate edge counts), and every detected pattern additionally
carries its full participant node detail (hop, tier, KYC/PEP/sanctions/watchlist) —
so the model never has to guess at, or go without, a fact it wasn't directly handed
(including exculpatory ones, e.g. a transaction narrative that plainly explains an
otherwise-unusual payment).
"""
from __future__ import annotations

from datetime import date
from typing import Optional

from pydantic import BaseModel


class DossierTransaction(BaseModel):
    """Individual transaction/correspondent-leg line item — full narrative text and
    per-transaction flags, not just an aggregated edge count, so the model can
    reason about (and isn't blind to) the actual reason a payment happened."""

    transaction_id: str
    leg_kind: str = "TRANSACTION"  # TRANSACTION | CORRESPONDENT_LEG
    transaction_date: date
    amount_usd: float
    currency: str
    debit_credit_indicator: Optional[str] = None
    counterparty_name: str
    narrative: Optional[str] = None
    swift_message_type: Optional[str] = None
    payment_route: Optional[str] = None
    high_value_flag: bool = False
    round_number_flag: bool = False
    threshold_proximity_flag: bool = False
    cash_transaction_flag: bool = False
    new_counterparty_flag: bool = False
    unusual_channel_flag: bool = False
    unusual_time_flag: bool = False
    high_risk_country_flag: bool = False
    fatf_greylist_country_flag: bool = False
    fatf_blacklist_country_flag: bool = False


class DossierEntity(BaseModel):
    canonical_entity_id: Optional[str] = None  # None for PRIOR_CASE / SUPERNODE nodes
    node_id: str
    label: str
    entity_type: str  # SUBJECT / COUNTERPARTY / PRIOR_CASE / SUPERNODE (node role)
    party_type: Optional[str] = None  # INDIVIDUAL / CORPORATE / BANK / UNKNOWN (who they are)
    hop: int  # distance from the subject — 0 = subject, 1 = direct counterparty, 2 = hop-2
    visibility_tier: int
    is_hsbc_customer: bool = False
    watchlist_flags: list[str] = []
    sanctions_flag: bool = False
    pep_flag: bool = False
    pep_tier: Optional[int] = None
    adverse_media_severity: Optional[str] = None
    internal_watchlist_flag: bool = False
    fatf_country_flag: Optional[str] = None
    kyc_status: Optional[str] = None
    kyc_gap_flag: bool = False
    # HSBC-customer-only KYC context (subject or an internal counterparty) —
    # None for external entities, which this dataset has no shell/rating file for.
    customer_risk_rating: Optional[str] = None
    shell_company_flag: Optional[bool] = None
    pattern_participant: bool = False
    is_supernode: bool = False
    supernode_member_count: Optional[int] = None
    supernode_aggregate_amount_usd: Optional[float] = None
    # This entity's own individual transaction line items — populated for every
    # individually-visible node (Tier 1 and Tier 2 individual), not just pattern
    # participants, so a benign explanation (e.g. a narrative reading "Probate
    # distribution - Estate of ...") is never invisible to the decision engine just
    # because no pattern fired. Supernode-collapsed entities are aggregate-only by
    # design (see supernode_member_count/supernode_aggregate_amount_usd) — that
    # collapsing exists specifically so routine noise isn't enumerated line-by-line.
    transactions: list[DossierTransaction] = []


class DossierEdge(BaseModel):
    edge_id: str
    source_node_id: str
    target_node_id: str
    edge_kind: str
    txn_count: int
    total_amount_usd: float
    # The "transfer window" — first/last date among the underlying
    # transactions/correspondent legs this edge aggregates.
    first_transaction_date: Optional[date] = None
    last_transaction_date: Optional[date] = None


class DossierPriorCaseLink(BaseModel):
    case_id: str
    case_reference: str
    linkage_level: str  # "subject" | "network"
    shared_entity_label: Optional[str] = None
    # The specific node in *this* case's own graph the link is about — the subject
    # for subject-level links, the specific shared counterparty for network-level
    # (cross-case) links. Lets the model connect this link to a concrete entity
    # instead of matching on the free-text label.
    linked_node_id: Optional[str] = None
    # Open / Closed / Pending — an Open prior case has no final disposition yet, so
    # investigator_decision being null there means "not decided", not "clean". Only
    # a Closed prior case's investigator_decision is a real, final signal; the model
    # (and the fallback engine) must not treat a still-open prior case's absent
    # decision as corroboration either way.
    case_status: str
    investigator_decision: Optional[str] = None
    months_old: float


class DossierPattern(BaseModel):
    pattern_id: str
    pattern_type: str
    pattern_weight: float
    description: str
    dra_corroborated: bool
    # Full participant node detail (hop, tier, KYC/PEP/sanctions/watchlist) inline —
    # the model shouldn't have to cross-reference the entities list by label.
    participants: list[DossierEntity]
    # The actual underlying transactions/correspondent legs, not just their IDs.
    transactions: list[DossierTransaction]


class CaseDossier(BaseModel):
    case_id: str
    subject_label: str
    dra_trigger_score: int
    dra_trigger_score_band: str
    dra_primary_driver: Optional[str] = None
    total_alerts: int
    alert_narratives: list[str] = []
    entities: list[DossierEntity]
    edges: list[DossierEdge]
    patterns: list[DossierPattern]
    prior_case_links: list[DossierPriorCaseLink]
    watchlist_hit_count: int
    tier1_node_count: int
    tier2_supernode_count: int
