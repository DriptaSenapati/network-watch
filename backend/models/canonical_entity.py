"""CanonicalEntity — populates the `canonical_entities` collection.

Persistent entity registry. Every raw counterparty mention resolves to a stable
`canonical_entity_id` via incremental Fellegi-Sunter matching against existing
entries first. Persists across cases — this is what makes cross-case linkage
possible.

Downstream impact: consumed by Pattern Detection (canonical IDs, not raw names),
Network Construction (nodes keyed by canonical_entity_id), Risk Scoring (scores
canonical entities), Copilot (queries by canonical ID), and audit_trail (every
resolution decision logged automatically via the pipeline graph's audit hook).
"""
from __future__ import annotations

from datetime import date, datetime
from typing import Optional

from pydantic import BaseModel


class CanonicalEntity(BaseModel):
    canonical_entity_id: str
    canonical_name: str
    entity_type: str  # INDIVIDUAL / CORPORATE / BANK / UNKNOWN
    is_hsbc_customer: bool
    hsbc_customer_id: Optional[str] = None
    raw_name_variants: list[str]
    # Auxiliary attributes accumulated across every raw mention resolved to this
    # entity — used as Fellegi-Sunter comparison fields (in addition to name
    # similarity) both within and across cases.
    known_bank_bics: list[str] = []
    known_account_countries: list[str] = []
    known_account_number_last4s: list[str] = []
    match_confidence: float
    first_seen_date: Optional[date] = None
    last_seen_date: Optional[date] = None
    created_at: datetime
    last_updated_at: datetime
