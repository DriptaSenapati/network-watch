"""Pattern Detection — layers graph-derived multi-transaction pattern detection on
top of ingested DRA typology tags. DRA tags corroborate; they are never treated as
ground truth on their own — every detector here independently re-derives the pattern
from the raw transaction data, then checks whether a DRA alert corroborates it.

CIRCULAR_FLOW / round-trip is detected **entity-wise** (primary): funds are followed
as directed transfers between resolved canonical entities — across BOTH the
`transactions` table (subject legs, direction from debit_credit_indicator) and the
`correspondent_transactions` table (an intermediate originator->beneficiary hop HSBC
would not otherwise see) — and a cycle is any directed path that leaves the subject and
returns to it, flowing forward in time, within `circular_flow_max_span_days` and
`circular_flow_max_cycle_len` legs. Money-laundering layering is definitionally
re-originated as separate payments at each hop (specifically to break the paper trail),
so a shared payment identifier cannot be relied on to stitch the hops together — the
entity graph can. To keep this from firing on ordinary two-way business (a payment and
its refund), an entity-wise cycle must contain at least one inter-party hop (an edge
between two non-subject entities), the hallmark of layering; C002's Crestline->Bluepeak
correspondent leg supplies exactly that.

The SWIFT gpi UETR chain is kept as a **secondary** corroboration signal only: hops of
one payment's own correspondent-bank routing share a UETR prefix (only the hop-sequence
segment differs). A UETR chain "closes" when its earliest transaction leg is a debit
away from the subject and its latest is a credit back — the same structural check as
before. A UETR-derived cycle is emitted only when it isn't already covered by an
entity-wise cycle (deduped on the underlying leg-id set); an entity-wise cycle that a
UETR chain also spans is noted as UETR-corroborated. This still catches the narrow case
of one payment's own convoluted multi-bank routing back to origin, without depending on
the (real-world-fragile) assumption that separate layering payments share an identifier.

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


_SUBJECT_SENTINEL = "__SUBJECT__"
_MAX_CIRCULAR_CYCLES = 64  # defensive ceiling on how many distinct cycles we enumerate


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


class _TransferEdge(NamedTuple):
    """One directed money movement between two nodes of the entity graph. A node is
    either a canonical_entity_id or the subject sentinel. Drawn from both the
    transactions table (a subject leg — direction from debit/credit) and the
    correspondent_transactions table (an intermediate originator->beneficiary hop)."""
    source: str
    target: str
    date: date
    amount_usd: float
    leg_kind: str  # "TRANSACTION" | "CORRESPONDENT_LEG"
    leg_id: str    # transaction_id or correspondent_txn_id
    display_name: str


class _CycleLeg(NamedTuple):
    """A normalized leg of a detected cycle — the common shape both the entity-wise
    and UETR paths reduce to, so PatternRecord/bridge emission is written once."""
    leg_id: str
    leg_kind: str
    display_name: str
    date: date
    amount_usd: float
    entity_ids: list[str]  # the non-subject canonical entities this leg touches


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


def _build_transfer_edges(
    transactions: list[Transaction],
    txn_to_entity: dict[str, str],
    correspondent_legs: list[CorrespondentTransaction],
    correspondent_party_to_entity: dict[str, str],
) -> list[_TransferEdge]:
    edges: list[_TransferEdge] = []
    for t in transactions:
        eid = txn_to_entity.get(t.transaction_id)
        if not eid:
            continue  # unresolved counterparty — can't place it in the entity graph
        if t.debit_credit_indicator == "D":
            source, target = _SUBJECT_SENTINEL, eid
        elif t.debit_credit_indicator == "C":
            source, target = eid, _SUBJECT_SENTINEL
        else:
            continue
        edges.append(_TransferEdge(
            source, target, t.transaction_date, t.amount_usd, "TRANSACTION",
            t.transaction_id, t.cpy_name,
        ))
    for leg in correspondent_legs:
        origin_eid = correspondent_party_to_entity.get(f"{leg.correspondent_txn_id}:ORIGINATOR")
        benef_eid = correspondent_party_to_entity.get(f"{leg.correspondent_txn_id}:BENEFICIARY")
        if not origin_eid or not benef_eid or origin_eid == benef_eid:
            continue  # entity consolidation couldn't resolve one side, or a self-loop
        edges.append(_TransferEdge(
            origin_eid, benef_eid, leg.transaction_date, leg.amount_usd, "CORRESPONDENT_LEG",
            leg.correspondent_txn_id,
            f"{leg.originator_name} -> {leg.beneficiary_name} (correspondent leg)",
        ))
    return edges


def _edge_to_cycle_leg(e: _TransferEdge) -> _CycleLeg:
    return _CycleLeg(
        leg_id=e.leg_id, leg_kind=e.leg_kind, display_name=e.display_name, date=e.date,
        amount_usd=e.amount_usd,
        entity_ids=[x for x in (e.source, e.target) if x != _SUBJECT_SENTINEL],
    )


def _find_entity_cycles(
    edges: list[_TransferEdge], max_cycle_len: int, max_span_days: int,
) -> list[list[_CycleLeg]]:
    """Directed cycle search from the subject sentinel: every simple path that leaves
    the subject and returns to it, flowing forward in time (each hop's date >= the
    previous hop's), within max_span_days and max_cycle_len legs, and containing at
    least one inter-party hop (an edge between two non-subject entities) so ordinary
    pay-then-refund two-way business can't fire. Bounded by the simple-path constraint
    (no intermediary entity revisited), the length/span limits, and a hard cycle cap."""
    adjacency: dict[str, list[_TransferEdge]] = {}
    for e in edges:
        if e.source == e.target:
            continue
        adjacency.setdefault(e.source, []).append(e)

    cycles: list[list[_CycleLeg]] = []
    seen_signatures: set[frozenset] = set()

    def dfs(node: str, path: list[_TransferEdge], visited_entities: set[str]) -> None:
        if len(cycles) >= _MAX_CIRCULAR_CYCLES:
            return
        if path and node == _SUBJECT_SENTINEL:
            has_interparty_hop = any(
                e.source != _SUBJECT_SENTINEL and e.target != _SUBJECT_SENTINEL for e in path
            )
            if len(path) >= 2 and has_interparty_hop:
                signature = frozenset(e.leg_id for e in path)
                if signature not in seen_signatures:
                    seen_signatures.add(signature)
                    cycles.append([_edge_to_cycle_leg(e) for e in path])
            return  # a cycle ends at the subject; don't extend past the close
        if len(path) >= max_cycle_len:
            return
        first_date = path[0].date if path else None
        last_date = path[-1].date if path else None
        for e in adjacency.get(node, []):
            if last_date is not None and e.date < last_date:
                continue  # funds must flow forward in time
            if first_date is not None and (e.date - first_date).days > max_span_days:
                continue
            nxt = e.target
            if nxt != _SUBJECT_SENTINEL and nxt in visited_entities:
                continue  # keep it a simple path — don't revisit an intermediary
            next_visited = visited_entities if nxt == _SUBJECT_SENTINEL else visited_entities | {nxt}
            dfs(nxt, path + [e], next_visited)

    dfs(_SUBJECT_SENTINEL, [], set())
    return cycles


def _find_uetr_cycles(
    transactions: list[Transaction],
    txn_to_entity: dict[str, str],
    correspondent_legs: list[CorrespondentTransaction],
    correspondent_party_to_entity: dict[str, str],
) -> list[list[_CycleLeg]]:
    """Secondary signal: group legs by masked SWIFT-UETR chain key; a chain closes when
    its first transaction leg is a subject debit and its last is a subject credit."""
    chains: dict[str, list[_ChainLeg]] = {}
    for t in transactions:
        if t.swift_uetr:
            chains.setdefault(_uetr_chain_key(t.swift_uetr), []).append(_ChainLeg(
                leg_kind="TRANSACTION", id=t.transaction_id,
                sort_key=(t.transaction_date, t.transaction_time), date=t.transaction_date,
                amount_usd=t.amount_usd, display_name=t.cpy_name,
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
                leg_kind="CORRESPONDENT_LEG", id=leg.correspondent_txn_id,
                sort_key=(leg.transaction_date, time.min), date=leg.transaction_date,
                amount_usd=leg.amount_usd,
                display_name=f"{leg.originator_name} -> {leg.beneficiary_name} (correspondent leg)",
                is_subject_debit=False, is_subject_credit=False,
                entity_ids=[eid for eid in entity_ids if eid],
            ))

    cycles: list[list[_CycleLeg]] = []
    for legs in chains.values():
        legs_sorted = sorted(legs, key=lambda leg: leg.sort_key)
        txn_legs = [leg for leg in legs_sorted if leg.leg_kind == "TRANSACTION"]
        if len(txn_legs) < 2 or not txn_legs[0].is_subject_debit or not txn_legs[-1].is_subject_credit:
            continue  # doesn't structurally close back to the subject
        cycles.append([
            _CycleLeg(leg_id=leg.id, leg_kind=leg.leg_kind, display_name=leg.display_name,
                      date=leg.date, amount_usd=leg.amount_usd, entity_ids=list(leg.entity_ids))
            for leg in legs_sorted
        ])
    return cycles


def _emit_cycle(
    case_id: str, subject_name: str, legs: list[_CycleLeg], alerts: list[Alert],
    pattern_weight: float, detection_method: str, uetr_corroborated: bool, now: datetime,
) -> tuple[PatternRecord, list[PatternTransactionBridge]]:
    first_leg, final_leg = legs[0], legs[-1]
    value_decay = (
        (first_leg.amount_usd - final_leg.amount_usd) / first_leg.amount_usd
        if first_leg.amount_usd else None
    )
    span_days = (final_leg.date - first_leg.date).days
    participant_entity_ids = sorted({eid for leg in legs for eid in leg.entity_ids})
    transaction_ids = [leg.leg_id for leg in legs if leg.leg_kind == "TRANSACTION"]
    correspondent_txn_ids = [leg.leg_id for leg in legs if leg.leg_kind == "CORRESPONDENT_LEG"]

    matched_alerts = [
        a for a in alerts
        if a.transaction_id in transaction_ids
        and a.alert_type
        and any(k in a.alert_type.lower() for k in ("round-trip", "layering", "circular"))
    ]

    decay_str = f"{value_decay:.2%}" if value_decay is not None else "n/a"
    chain_desc = " -> ".join([subject_name] + [leg.display_name for leg in legs])
    method_note = "entity flow" if detection_method == "ENTITY" else "SWIFT UETR chain"
    corroboration = " (UETR-corroborated)" if uetr_corroborated else ""
    pattern_id = f"PAT-{uuid.uuid4().hex[:12].upper()}"

    pattern = PatternRecord(
        pattern_id=pattern_id, case_id=case_id, pattern_type="CIRCULAR_FLOW",
        pattern_weight=pattern_weight, participant_canonical_entity_ids=participant_entity_ids,
        transaction_ids=transaction_ids, correspondent_txn_ids=correspondent_txn_ids,
        description=(
            f"{len(legs)}-leg circular flow closing within {span_days} days via "
            f"{method_note}{corroboration}, value decay {decay_str}: {chain_desc}"
        ),
        dra_corroborated=bool(matched_alerts),
        dra_alert_ids=[a.alert_id for a in matched_alerts],
        dra_score=(max(a.alert_score for a in matched_alerts) / 100.0) if matched_alerts else None,
        detected_at=now,
    )
    bridges = [
        PatternTransactionBridge(
            bridge_id=f"BRG-{uuid.uuid4().hex[:12].upper()}", pattern_id=pattern_id,
            transaction_id=leg.leg_id, role=_role_for_position(i, len(legs)),
            sequence_order=i, leg_kind=leg.leg_kind,
        )
        for i, leg in enumerate(legs)
    ]
    return pattern, bridges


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
    max_cycle_len: int = 6,
    max_span_days: int = 60,
) -> tuple[list[PatternRecord], list[PatternTransactionBridge]]:
    """Primary: entity-wise directed cycle search. Secondary: SWIFT-UETR chain matching,
    emitted only for cycles the entity-wise pass didn't already cover. An entity-wise
    cycle that a UETR chain also spans is flagged UETR-corroborated."""
    now = now or datetime.now(timezone.utc)
    correspondent_legs = correspondent_legs or []
    correspondent_party_to_entity = correspondent_party_to_entity or {}

    transfer_edges = _build_transfer_edges(
        transactions, txn_to_entity, correspondent_legs, correspondent_party_to_entity,
    )
    entity_cycles = _find_entity_cycles(transfer_edges, max_cycle_len, max_span_days)
    uetr_cycles = _find_uetr_cycles(
        transactions, txn_to_entity, correspondent_legs, correspondent_party_to_entity,
    )

    entity_signatures = [frozenset(leg.leg_id for leg in c) for c in entity_cycles]
    uetr_signatures = [frozenset(leg.leg_id for leg in c) for c in uetr_cycles]

    patterns: list[PatternRecord] = []
    bridges: list[PatternTransactionBridge] = []

    for legs, sig in zip(entity_cycles, entity_signatures):
        corroborated = any(sig <= us or us <= sig for us in uetr_signatures)
        pattern, cycle_bridges = _emit_cycle(
            case_id, subject_name, legs, alerts, pattern_weight, "ENTITY", corroborated, now,
        )
        patterns.append(pattern)
        bridges.extend(cycle_bridges)

    for legs, usig in zip(uetr_cycles, uetr_signatures):
        if any(usig <= esig for esig in entity_signatures):
            continue  # the entity-wise pass already reported this cycle
        pattern, cycle_bridges = _emit_cycle(
            case_id, subject_name, legs, alerts, pattern_weight, "UETR", False, now,
        )
        patterns.append(pattern)
        bridges.extend(cycle_bridges)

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
    circular_flow_max_cycle_len: int = 6,
    circular_flow_max_span_days: int = 60,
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
            correspondent_legs=correspondent_legs, correspondent_party_to_entity=correspondent_party_to_entity,
            now=now, max_cycle_len=circular_flow_max_cycle_len, max_span_days=circular_flow_max_span_days,
        ),
        detect_structuring(case_id, transactions, txn_to_entity, pattern_weights["STRUCTURING"], now=now),
        detect_pass_through(case_id, transactions, txn_to_entity, pattern_weights["PASS_THROUGH"], now=now),
        detect_mule_fan_in(case_id, transactions, txn_to_entity, pattern_weights["MULE_FAN_IN"], now=now),
    ):
        all_patterns.extend(patterns)
        all_bridges.extend(bridges)

    all_patterns.extend(detect_cross_case(case_id, entities, window_start, pattern_weights["CROSS_CASE"], now))

    return all_patterns, all_bridges
