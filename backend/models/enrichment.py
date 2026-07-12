"""Remaining runtime-collection models: counterparty_enrichment,
pattern_transaction_bridge, sar_filings, audit_trail.

Grouped here rather than one file each, per CLAUDE.md's directory tree which does
not list separate files for these four.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any, Optional

from pydantic import BaseModel


class CounterpartyEnrichment(BaseModel):
    """Populates `counterparty_enrichment`, keyed by canonical_entity_id."""

    canonical_entity_id: str
    is_hsbc_customer: bool
    hsbc_customer_id: Optional[str] = None
    sanctions_flag: bool = False
    sanctions_details: Optional[str] = None
    pep_flag: bool = False
    pep_tier: Optional[int] = None  # 1 or 2
    pep_details: Optional[str] = None
    adverse_media_flag: bool = False
    adverse_media_severity: Optional[str] = None  # low / medium / high
    internal_watchlist_flag: bool = False
    fatf_country_flag: Optional[str] = None  # grey / black / None
    kyc_status: Optional[str] = None
    kyc_gap_flag: bool = False
    screened_at: datetime


class PatternTransactionBridge(BaseModel):
    """Populates `pattern_transaction_bridge` — many-to-many pattern<->transaction link."""

    bridge_id: str
    pattern_id: str
    transaction_id: str
    role: str  # Initiator / Hop_1 / Continuation / Completion
    sequence_order: int
    # TRANSACTION means transaction_id is a real transactions.transaction_id;
    # CORRESPONDENT_LEG means it's a correspondent_transactions.correspondent_txn_id
    # (a synthetic, HSBC-invisible leg revealed only via correspondent banking data).
    leg_kind: str = "TRANSACTION"


class SarFiling(BaseModel):
    """Populates `sar_filings` — only created when decision == SAR."""

    sar_filing_id: str
    case_id: str
    filing_status: str  # Draft / Filed / Pending Review
    narrative: str
    supporting_transaction_ids: list[str]
    supporting_canonical_entity_ids: list[str]
    jurisdiction: str
    regulator: str
    created_at: datetime


class AuditTrailEntry(BaseModel):
    """Populates `audit_trail` — one entry per pipeline node execution."""

    audit_id: str
    case_id: str
    node_name: str
    input_state_keys: list[str]
    output_state_keys: list[str]
    details: dict[str, Any] = {}
    timestamp: datetime
