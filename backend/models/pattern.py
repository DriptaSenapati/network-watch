"""PatternRecord — populates the `patterns` collection.

One row per detected multi-transaction pattern (structuring, circular flow,
pass-through layering, mule fan-in, cross-case). DRA typology tags are layered
on top as corroboration, never recomputed.

Downstream impact: consumed by Network Construction (pattern participants are
always Tier-1 visible), Risk Scoring (structure score formula), and
pattern_transaction_bridge (models/enrichment.py) for per-transaction role detail.
"""
from __future__ import annotations

from datetime import datetime
from typing import Optional

from pydantic import BaseModel


class PatternRecord(BaseModel):
    pattern_id: str
    case_id: str
    pattern_type: str  # CIRCULAR_FLOW / STRUCTURING / PASS_THROUGH / MULE_FAN_IN / CROSS_CASE
    pattern_weight: float
    participant_canonical_entity_ids: list[str]
    participant_node_ids: list[str] = []
    transaction_ids: list[str]
    # Correspondent-leg ids corroborating this pattern (e.g. the hidden middle hop of
    # a circular flow) — a separate ID space from transaction_ids, never conflated.
    correspondent_txn_ids: list[str] = []
    description: str
    dra_corroborated: bool = False
    dra_alert_ids: list[str] = []
    dra_score: Optional[float] = None  # 0-1, used in structure score's dra_score * 15 term
    detected_at: datetime
