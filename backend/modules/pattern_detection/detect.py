"""Pattern Detection — layers graph-derived multi-transaction pattern detection on
top of ingested DRA typology tags. DRA tags corroborate; they are never treated as
ground truth on their own — every detector here independently re-derives the pattern
from the raw transaction data, then checks whether a DRA alert corroborates it.

CIRCULAR_FLOW / round-trip is detected via the SWIFT gpi UETR chain: hops of the same
underlying payment share a UETR prefix (only the hop-sequence segment differs) as
funds move through correspondent banks. A chain "closes" when its earliest real
transaction leg is a debit away from the subject and its latest real transaction leg
is a credit back to the subject — a structural check on the subject's own transaction
directions, not the self-reported `ultimate_beneficiary` free-text field (which can
legitimately name a different declared party while the money still structurally
returns — itself a layering red flag, not evidence the chain didn't close).
`correspondent_transactions` rows sharing the same UETR chain are folded in as
corroborating intermediate hops (revealing forwarding HSBC would not otherwise see)
but are never required to close the loop themselves, so a plain 2-leg cycle with no
correspondent data still fires correctly. This generalizes to any chain length — it
is not hardcoded to a specific counterparty pair.

STRUCTURING / PASS_THROUGH / MULE_FAN_IN are simpler heuristics gated on
`high_value_flag` so ordinary low-value retail/living-expense activity (refunds,
salary, routine bills) can never spuriously trigger them.

CROSS_CASE is a best-effort proxy: this dataset has no dedicated cross-case bridge
table, so we treat a canonical entity whose `first_seen_date` predates this case's
own lookback window as evidence it was already known from another case's network
(the canonical_entities registry persists across cases).

Downstream impact: Network Construction marks every pattern participant Tier-1
visible regardless of hop distance; Risk Scoring applies pattern_participant
(decay-exempt) to every participant and folds pattern weights into the structure
score; pattern_transaction_bridge records the per-transaction role for drill-down.
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, time, timedelta, timezone
from typing import NamedTuple, Optional

from backend.models.base import Alert, CorrespondentTransaction, Transaction
from backend.models.enrichment import PatternTransactionBridge
from backend.models.pattern import PatternRecord


class _ChainLeg(NamedTuple):
    leg_kind: str  # "TRANSACTION" | "CORRESPONDENT_LEG"
    id: str
    sort_key: tuple
    date: date
    amount_usd: float
    display_name: str
    is_subject_debit: bool
    is_subject_credit: bool
    entity_ids: list[str]


def _uetr_chain_key(uetr: str) -> str:
    parts = uetr.split("-")
    if len(parts) >= 4:
        parts[3] = "*"  # blank the hop-sequence segment, keep the rest as the chain id
    return "-".join(parts)


def _role_for_position(index: int, total: int) -> str:
    if index == 0:
        return "Initiator"
    if index == total - 1:
        return "Completion"
    if index == 1:
        return "Hop_1"
    return "Continuation"


def detect_circular_flow(
    case_id: str,
    transactions: list[Transaction],
    txn_to_entity: dict[str, str],
    subject_name: str,
    alerts: list[Alert],
    pattern_weight: float,
    correspondent_legs: Optional[list[CorrespondentTransaction]] = None,
    correspondent_party_to_entity: Optional[dict[str, str]] = None,
    now: Optional[datetime] = None,
) -> tuple[list[PatternRecord], list[PatternTransactionBridge]]:
    now = now or datetime.now(timezone.utc)
    correspondent_legs = correspondent_legs or []
    correspondent_party_to_entity = correspondent_party_to_entity or {}

    chains: dict[str, list[_ChainLeg]] = {}
    for t in transactions:
        if t.swift_uetr:
            chains.setdefault(_uetr_chain_key(t.swift_uetr), []).append(_ChainLeg(
                leg_kind="TRANSACTION",
                id=t.transaction_id,
                sort_key=(t.transaction_date, t.transaction_time),
                date=t.transaction_date,
                amount_usd=t.amount_usd,
                display_name=t.cpy_name,
                is_subject_debit=t.debit_credit_indicator == "D",
                is_subject_credit=t.debit_credit_indicator == "C",
                entity_ids=[txn_to_entity[t.transaction_id]] if t.transaction_id in txn_to_entity else [],
            ))
    for leg in correspondent_legs:
        if leg.swift_uetr:
            entity_ids = [
                correspondent_party_to_entity.get(f"{leg.correspondent_txn_id}:ORIGINATOR"),
                correspondent_party_to_entity.get(f"{leg.correspondent_txn_id}:BENEFICIARY"),
            ]
            chains.setdefault(_uetr_chain_key(leg.swift_uetr), []).append(_ChainLeg(
                leg_kind="CORRESPONDENT_LEG",
                id=leg.correspondent_txn_id,
                sort_key=(leg.transaction_date, time.min),
                date=leg.transaction_date,
                amount_usd=leg.amount_usd,
                display_name=f"{leg.originator_name} -> {leg.beneficiary_name} (correspondent leg)",
                is_subject_debit=False,
                is_subject_credit=False,
                entity_ids=[eid for eid in entity_ids if eid],
            ))

    patterns: list[PatternRecord] = []
    bridges: list[PatternTransactionBridge] = []

    for chain_key, legs in chains.items():
        legs_sorted = sorted(legs, key=lambda leg: leg.sort_key)
        txn_legs = [leg for leg in legs_sorted if leg.leg_kind == "TRANSACTION"]
        if len(txn_legs) < 2 or not txn_legs[0].is_subject_debit or not txn_legs[-1].is_subject_credit:
            continue  # doesn't structurally close back to the subject — not a circular flow

        first_leg = legs_sorted[0]
        final_leg = legs_sorted[-1]
        value_decay = (
            (first_leg.amount_usd - final_leg.amount_usd) / first_leg.amount_usd
            if first_leg.amount_usd else None
        )
        span_days = (final_leg.date - first_leg.date).days

        participant_entity_ids = sorted({eid for leg in legs_sorted for eid in leg.entity_ids})
        transaction_ids = [leg.id for leg in legs_sorted if leg.leg_kind == "TRANSACTION"]
        correspondent_txn_ids = [leg.id for leg in legs_sorted if leg.leg_kind == "CORRESPONDENT_LEG"]

        matched_alerts = [
            a for a in alerts
            if a.transaction_id in transaction_ids
            and any(k in a.alert_type.lower() for k in ("round-trip", "layering", "circular"))
        ]

        decay_str = f"{value_decay:.2%}" if value_decay is not None else "n/a"
        chain_desc = " -> ".join([subject_name] + [leg.display_name for leg in legs_sorted])
        pattern_id = f"PAT-{uuid.uuid4().hex[:12].upper()}"

        patterns.append(PatternRecord(
            pattern_id=pattern_id,
            case_id=case_id,
            pattern_type="CIRCULAR_FLOW",
            pattern_weight=pattern_weight,
            participant_canonical_entity_ids=participant_entity_ids,
            transaction_ids=transaction_ids,
            correspondent_txn_ids=correspondent_txn_ids,
            description=(
                f"{len(legs_sorted)}-leg circular flow closing within {span_days} days "
                f"via SWIFT UETR chain, value decay {decay_str}: {chain_desc}"
            ),
            dra_corroborated=bool(matched_alerts),
            dra_alert_ids=[a.alert_id for a in matched_alerts],
            dra_score=(max(a.alert_score for a in matched_alerts) / 100.0) if matched_alerts else None,
            detected_at=now,
        ))

        for i, leg in enumerate(legs_sorted):
            bridges.append(PatternTransactionBridge(
                bridge_id=f"BRG-{uuid.uuid4().hex[:12].upper()}",
                pattern_id=pattern_id,
                transaction_id=leg.id,
                role=_role_for_position(i, len(legs_sorted)),
                sequence_order=i,
                leg_kind=leg.leg_kind,
            ))

    return patterns, bridges


def detect_structuring(
    case_id: str,
    transactions: list[Transaction],
    txn_to_entity: dict[str, str],
    pattern_weight: float,
    window_days: int = 7,
    min_count: int = 3,
    now: Optional[datetime] = None,
) -> tuple[list[PatternRecord], list[PatternTransactionBridge]]:
    """Multiple threshold-proximity transactions with the same counterparty inside a
    short window — classic smurfing. Gated on `threshold_proximity_flag`, which is
    already computed at ingestion (within 15% below the reporting threshold)."""
    now = now or datetime.now(timezone.utc)
    by_entity: dict[str, list[Transaction]] = {}
    for t in transactions:
        if t.threshold_proximity_flag and t.transaction_id in txn_to_entity:
            by_entity.setdefault(txn_to_entity[t.transaction_id], []).append(t)

    patterns: list[PatternRecord] = []
    bridges: list[PatternTransactionBridge] = []
    for entity_id, txns in by_entity.items():
        txns_sorted = sorted(txns, key=lambda t: t.transaction_date)
        window: list[Transaction] = []
        for t in txns_sorted:
            window = [w for w in window if (t.transaction_date - w.transaction_date).days <= window_days] + [t]
            if len(window) >= min_count:
                pattern_id = f"PAT-{uuid.uuid4().hex[:12].upper()}"
                patterns.append(PatternRecord(
                    pattern_id=pattern_id,
                    case_id=case_id,
                    pattern_type="STRUCTURING",
                    pattern_weight=pattern_weight,
                    participant_canonical_entity_ids=[entity_id],
                    transaction_ids=[w.transaction_id for w in window],
                    description=(
                        f"{len(window)} threshold-proximity transactions with the same "
                        f"counterparty within {window_days} days"
                    ),
                    dra_corroborated=False,
                    detected_at=now,
                ))
                for i, w in enumerate(window):
                    bridges.append(PatternTransactionBridge(
                        bridge_id=f"BRG-{uuid.uuid4().hex[:12].upper()}",
                        pattern_id=pattern_id,
                        transaction_id=w.transaction_id,
                        role=_role_for_position(i, len(window)),
                        sequence_order=i,
                    ))
                window = []
    return patterns, bridges


def detect_pass_through(
    case_id: str,
    transactions: list[Transaction],
    txn_to_entity: dict[str, str],
    pattern_weight: float,
    window_days: int = 3,
    min_ratio: float = 0.85,
    now: Optional[datetime] = None,
) -> tuple[list[PatternRecord], list[PatternTransactionBridge]]:
    """Subject's account used as a conduit: a high-value inbound followed quickly by
    a high-value outbound to a different counterparty for a similar amount. Gated on
    high_value_flag on both legs so ordinary living-expense timing coincidences
    (salary in, bills out) can never match."""
    now = now or datetime.now(timezone.utc)
    credits = sorted(
        [t for t in transactions if t.debit_credit_indicator == "C" and t.high_value_flag],
        key=lambda t: t.transaction_date,
    )
    debits = sorted(
        [t for t in transactions if t.debit_credit_indicator == "D" and t.high_value_flag],
        key=lambda t: t.transaction_date,
    )

    patterns: list[PatternRecord] = []
    bridges: list[PatternTransactionBridge] = []
    for c in credits:
        for d in debits:
            days_between = (d.transaction_date - c.transaction_date).days
            if not (0 <= days_between <= window_days):
                continue
            if c.cpy_name == d.cpy_name or c.amount_usd == 0:
                continue
            ratio = d.amount_usd / c.amount_usd
            if ratio < min_ratio:
                continue
            entity_ids = [
                txn_to_entity[t.transaction_id] for t in (c, d) if t.transaction_id in txn_to_entity
            ]
            pattern_id = f"PAT-{uuid.uuid4().hex[:12].upper()}"
            patterns.append(PatternRecord(
                pattern_id=pattern_id,
                case_id=case_id,
                pattern_type="PASS_THROUGH",
                pattern_weight=pattern_weight,
                participant_canonical_entity_ids=sorted(set(entity_ids)),
                transaction_ids=[c.transaction_id, d.transaction_id],
                description=(
                    f"High-value inbound from {c.cpy_name} on {c.transaction_date} passed "
                    f"through to {d.cpy_name} within {days_between} days at {ratio:.0%} of value"
                ),
                dra_corroborated=False,
                detected_at=now,
            ))
            for i, t in enumerate((c, d)):
                bridges.append(PatternTransactionBridge(
                    bridge_id=f"BRG-{uuid.uuid4().hex[:12].upper()}",
                    pattern_id=pattern_id,
                    transaction_id=t.transaction_id,
                    role=_role_for_position(i, 2),
                    sequence_order=i,
                ))
    return patterns, bridges


def detect_mule_fan_in(
    case_id: str,
    transactions: list[Transaction],
    txn_to_entity: dict[str, str],
    pattern_weight: float,
    window_days: int = 30,
    min_distinct_senders: int = 5,
    now: Optional[datetime] = None,
) -> tuple[list[PatternRecord], list[PatternTransactionBridge]]:
    """Many distinct high-value senders converging on the subject within a short
    window. Gated on high_value_flag so ordinary refund/rebate noise can't trigger it."""
    now = now or datetime.now(timezone.utc)
    inbound = sorted(
        [t for t in transactions if t.debit_credit_indicator == "C" and t.high_value_flag],
        key=lambda t: t.transaction_date,
    )

    patterns: list[PatternRecord] = []
    bridges: list[PatternTransactionBridge] = []
    window: list[Transaction] = []
    for t in inbound:
        window = [w for w in window if (t.transaction_date - w.transaction_date).days <= window_days] + [t]
        distinct_senders = {w.cpy_name for w in window}
        if len(distinct_senders) >= min_distinct_senders:
            pattern_id = f"PAT-{uuid.uuid4().hex[:12].upper()}"
            entity_ids = sorted({
                txn_to_entity[w.transaction_id] for w in window if w.transaction_id in txn_to_entity
            })
            patterns.append(PatternRecord(
                pattern_id=pattern_id,
                case_id=case_id,
                pattern_type="MULE_FAN_IN",
                pattern_weight=pattern_weight,
                participant_canonical_entity_ids=entity_ids,
                transaction_ids=[w.transaction_id for w in window],
                description=(
                    f"{len(distinct_senders)} distinct high-value senders converging "
                    f"within {window_days} days"
                ),
                dra_corroborated=False,
                detected_at=now,
            ))
            for i, w in enumerate(window):
                bridges.append(PatternTransactionBridge(
                    bridge_id=f"BRG-{uuid.uuid4().hex[:12].upper()}",
                    pattern_id=pattern_id,
                    transaction_id=w.transaction_id,
                    role=_role_for_position(i, len(window)),
                    sequence_order=i,
                ))
            window = []
    return patterns, bridges


def detect_cross_case(
    case_id: str,
    entities: list,  # list[CanonicalEntity]
    window_start: date,
    pattern_weight: float,
    now: Optional[datetime] = None,
) -> list[PatternRecord]:
    """Best-effort proxy: an entity already present in the persistent canonical_entities
    registry before this case's own lookback window began was necessarily seen via
    some other case's network."""
    now = now or datetime.now(timezone.utc)
    reused = [e for e in entities if e.first_seen_date and e.first_seen_date < window_start]
    if not reused:
        return []
    return [PatternRecord(
        pattern_id=f"PAT-{uuid.uuid4().hex[:12].upper()}",
        case_id=case_id,
        pattern_type="CROSS_CASE",
        pattern_weight=pattern_weight,
        participant_canonical_entity_ids=[e.canonical_entity_id for e in reused],
        transaction_ids=[],
        description=(
            f"{len(reused)} canonical entit{'y' if len(reused)==1 else 'ies'} already "
            f"known from another case's network prior to this case's lookback window"
        ),
        dra_corroborated=False,
        detected_at=now,
    )]


def detect_patterns(
    case_id: str,
    transactions: list[Transaction],
    txn_to_entity: dict[str, str],
    entities: list,  # list[CanonicalEntity]
    subject_name: str,
    alerts: list[Alert],
    window_start: date,
    pattern_weights: dict[str, float],
    correspondent_legs: Optional[list[CorrespondentTransaction]] = None,
    correspondent_party_to_entity: Optional[dict[str, str]] = None,
    now: Optional[datetime] = None,
) -> tuple[list[PatternRecord], list[PatternTransactionBridge]]:
    """Runs every detector and returns the combined pattern + bridge records for the case.

    correspondent_legs / correspondent_party_to_entity are consumed only by
    detect_circular_flow today — STRUCTURING / PASS_THROUGH / MULE_FAN_IN are
    heuristics purely over the subject's own transactions and are not extended here.
    """
    now = now or datetime.now(timezone.utc)
    all_patterns: list[PatternRecord] = []
    all_bridges: list[PatternTransactionBridge] = []

    for patterns, bridges in (
        detect_circular_flow(
            case_id, transactions, txn_to_entity, subject_name, alerts, pattern_weights["CIRCULAR_FLOW"],
            correspondent_legs=correspondent_legs, correspondent_party_to_entity=correspondent_party_to_entity, now=now,
        ),
        detect_structuring(case_id, transactions, txn_to_entity, pattern_weights["STRUCTURING"], now=now),
        detect_pass_through(case_id, transactions, txn_to_entity, pattern_weights["PASS_THROUGH"], now=now),
        detect_mule_fan_in(case_id, transactions, txn_to_entity, pattern_weights["MULE_FAN_IN"], now=now),
    ):
        all_patterns.extend(patterns)
        all_bridges.extend(bridges)

    all_patterns.extend(detect_cross_case(case_id, entities, window_start, pattern_weights["CROSS_CASE"], now))

    return all_patterns, all_bridges
