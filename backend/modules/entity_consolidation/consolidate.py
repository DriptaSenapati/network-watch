"""Entity Consolidation — resolves raw counterparty mentions into canonical entities.

HSBC-internal counterparties (cpy_is_hsbc_customer + cpy_hsbc_customer_id) resolve
deterministically to a stable per-customer canonical ID — no fuzzy matching needed,
they're already deduplicated in the `customers` collection.

External counterparties are resolved via incremental Fellegi-Sunter probabilistic
linkage against the *existing* canonical_entities registry first (this is what makes
cross-case linkage work — the registry persists across cases), then against entities
newly created earlier in this same run. Comparison fields: normalized name similarity
(legal-suffix-stripped, difflib ratio), bank BIC, account country, and masked account
number last-4 — each contributes a log2(m/u) agreement or log2((1-m)/(1-u))
disagreement weight; the summed weight converts to a match-confidence probability.

Downstream impact: Pattern Detection, Network Construction, and Risk Scoring all key
off canonical_entity_id, never raw cpy_name. Getting this module wrong (e.g. failing
to collapse "Crestline Global FZE" / "CRESTLINE GLBL FZE LLC" into one entity) breaks
every downstream module for a case built around that consolidation.
"""
from __future__ import annotations

import difflib
import math
import re
import uuid
from datetime import datetime, timezone
from typing import Optional

from backend.models.base import CorrespondentTransaction, Transaction
from backend.models.canonical_entity import CanonicalEntity

_LEGAL_SUFFIXES = {
    "LTD", "LIMITED", "LLC", "LLP", "INC", "INCORPORATED", "CORP", "CORPORATION",
    "PLC", "CO", "COMPANY", "GMBH", "SA", "NV", "BV", "FZE", "FZC", "FZ", "LP",
    "SRL", "SPA", "AG", "KFT", "OY", "AB", "AS", "SARL", "PTE", "PTY",
}

_NAME_SIMILARITY_MATCH_RATIO = 0.82

# Fellegi-Sunter per-field (m_prob, u_prob): probability of agreement given a true
# match vs. given a non-match. log2(m/u) is the agreement weight, log2((1-m)/(1-u))
# the disagreement weight. Fields are skipped (contribute 0) when either side lacks
# the data — absence of a bank BIC on a cash-heavy mention shouldn't count against it.
#
# Name is the dominant, near-decisive signal: two legal-suffix-stripped names that
# are near-identical are overwhelmingly likely to be the same entity, so m/u is set
# far apart (agree ~ +6.6, disagree ~ -4.3). Banking metadata (bank BIC, account
# country, account number) is deliberately weak corroborating evidence, not a
# disqualifier: real corporates route cross-border trade through many different
# correspondent banks/accounts, so a mismatch there is only mildly informative — and
# layering specifically exploits this by routing each hop through a different bank,
# which must not be allowed to veto a strong name match.
_FS_FIELDS: dict[str, tuple[float, float]] = {
    "name": (0.95, 0.01),
    "bank_bic": (0.60, 0.40),
    "account_country": (0.55, 0.45),
    "account_number_last4": (0.50, 0.40),
}

_FS_MATCH_WEIGHT_THRESHOLD = 2.0  # log2 units — ~0.8 posterior at equal prior odds


def normalize_name(raw: str) -> str:
    upper = raw.upper()
    cleaned = re.sub(r"[^A-Z0-9 ]", " ", upper)
    tokens = [t for t in cleaned.split() if t not in _LEGAL_SUFFIXES]
    return " ".join(tokens)


def _name_agrees(mention_name: str, known_variants: list[str]) -> bool:
    normalized_mention = normalize_name(mention_name)
    return any(
        difflib.SequenceMatcher(None, normalized_mention, normalize_name(variant)).ratio()
        >= _NAME_SIMILARITY_MATCH_RATIO
        for variant in known_variants
    )


def _field_weight(agree: bool, m: float, u: float) -> float:
    return math.log2(m / u) if agree else math.log2((1 - m) / (1 - u))


def _weight_to_probability(weight: float) -> float:
    """Convert a log2 likelihood-ratio to a posterior match probability at equal prior odds."""
    return 1.0 / (1.0 + 2.0 ** (-weight))


class _Mention:
    __slots__ = ("name", "bank_bic", "account_country", "account_number_last4", "seen_date")

    def __init__(self, name: str, bank_bic: Optional[str], account_country: Optional[str],
                 account_number_last4: Optional[str], seen_date) -> None:
        self.name = name
        self.bank_bic = bank_bic
        self.account_country = account_country
        self.account_number_last4 = account_number_last4
        # When this mention actually landed in HSBC's own systems — NOT the nominal
        # transaction_date. A pipeline is triggered by ingestion in real deployment
        # (per CLAUDE.md, cases/alerts fire automatically as data arrives), so
        # "when did we first know about this counterparty" is an ingestion-time
        # question. Using transaction_date instead would let a backdated or
        # late-arriving transaction (e.g. a correspondent-leg cover payment only
        # revealed weeks later via SWIFT gpi tracking) claim an entity was "first
        # seen" earlier than HSBC's own systems actually knew about it.
        self.seen_date = seen_date

    @classmethod
    def from_transaction(cls, txn: Transaction) -> "_Mention":
        return cls(
            txn.cpy_name, txn.cpy_bank_bic, txn.cpy_account_country, txn.cpy_account_number,
            txn.ingestion_timestamp.date(),
        )

    @classmethod
    def from_correspondent_party(cls, leg: CorrespondentTransaction, side: str) -> "_Mention":
        """side is 'ORIGINATOR' or 'BENEFICIARY'. The correspondent table has no
        separate account-country field distinct from the bank's own country — the
        bank country is used as a weak corroborating proxy, same role account_country
        plays for an ordinary transaction mention. No ingestion_timestamp field exists
        on this table (unlike Transaction) — created_at (when this correspondent-leg
        record was itself written to the datastore, i.e. when the cover-payment
        tracking revealed it) is the closest equivalent "landed in the system" date."""
        if side == "ORIGINATOR":
            return cls(leg.originator_name, leg.originator_bank_bic, leg.originator_bank_country,
                       leg.originator_account_number, leg.created_at.date())
        return cls(leg.beneficiary_name, leg.beneficiary_bank_bic, leg.beneficiary_bank_country,
                   leg.beneficiary_account_number, leg.created_at.date())


def fellegi_sunter_score(mention: _Mention, entity: CanonicalEntity) -> float:
    total = 0.0
    m, u = _FS_FIELDS["name"]
    total += _field_weight(_name_agrees(mention.name, entity.raw_name_variants), m, u)

    if mention.bank_bic and entity.known_bank_bics:
        m, u = _FS_FIELDS["bank_bic"]
        total += _field_weight(mention.bank_bic in entity.known_bank_bics, m, u)

    if mention.account_country and entity.known_account_countries:
        m, u = _FS_FIELDS["account_country"]
        total += _field_weight(mention.account_country in entity.known_account_countries, m, u)

    if mention.account_number_last4 and entity.known_account_number_last4s:
        m, u = _FS_FIELDS["account_number_last4"]
        total += _field_weight(
            mention.account_number_last4 in entity.known_account_number_last4s, m, u
        )

    return total


def _best_match(mention: _Mention, candidates: list[CanonicalEntity]) -> Optional[tuple[CanonicalEntity, float]]:
    best: Optional[tuple[CanonicalEntity, float]] = None
    for entity in candidates:
        weight = fellegi_sunter_score(mention, entity)
        if weight >= _FS_MATCH_WEIGHT_THRESHOLD and (best is None or weight > best[1]):
            best = (entity, weight)
    return best


def _merge_mention_into_entity(entity: CanonicalEntity, mention: _Mention, weight: float, now: datetime) -> CanonicalEntity:
    if mention.name not in entity.raw_name_variants:
        entity.raw_name_variants.append(mention.name)
    if mention.bank_bic and mention.bank_bic not in entity.known_bank_bics:
        entity.known_bank_bics.append(mention.bank_bic)
    if mention.account_country and mention.account_country not in entity.known_account_countries:
        entity.known_account_countries.append(mention.account_country)
    if mention.account_number_last4 and mention.account_number_last4 not in entity.known_account_number_last4s:
        entity.known_account_number_last4s.append(mention.account_number_last4)
    entity.match_confidence = max(entity.match_confidence, _weight_to_probability(weight))
    entity.first_seen_date = min(d for d in (entity.first_seen_date, mention.seen_date) if d is not None)
    entity.last_seen_date = max(d for d in (entity.last_seen_date, mention.seen_date) if d is not None)
    entity.last_updated_at = now
    return entity


def _new_external_entity(mention: _Mention, now: datetime) -> CanonicalEntity:
    return CanonicalEntity(
        canonical_entity_id=f"CE-{uuid.uuid4().hex[:12].upper()}",
        canonical_name=normalize_name(mention.name).title() or mention.name,
        entity_type="UNKNOWN",
        is_hsbc_customer=False,
        hsbc_customer_id=None,
        raw_name_variants=[mention.name],
        known_bank_bics=[mention.bank_bic] if mention.bank_bic else [],
        known_account_countries=[mention.account_country] if mention.account_country else [],
        known_account_number_last4s=[mention.account_number_last4] if mention.account_number_last4 else [],
        match_confidence=1.0,  # first-seen mention defines the entity
        first_seen_date=mention.seen_date,
        last_seen_date=mention.seen_date,
        created_at=now,
        last_updated_at=now,
    )


def _internal_entity_id(hsbc_customer_id: str) -> str:
    return f"CE-INT-{hsbc_customer_id}"


def _resolve_internal(txn: Transaction, existing_by_id: dict[str, CanonicalEntity], now: datetime) -> CanonicalEntity:
    # See _Mention.seen_date's comment: ingestion_timestamp, not transaction_date —
    # "first seen" means "first known to HSBC's own systems", not the nominal date
    # printed on the payment message.
    seen_date = txn.ingestion_timestamp.date()
    entity_id = _internal_entity_id(txn.cpy_hsbc_customer_id)  # type: ignore[arg-type]
    existing = existing_by_id.get(entity_id)
    if existing is not None:
        existing.first_seen_date = min(d for d in (existing.first_seen_date, seen_date) if d is not None)
        existing.last_seen_date = max(d for d in (existing.last_seen_date, seen_date) if d is not None)
        existing.last_updated_at = now
        return existing
    return CanonicalEntity(
        canonical_entity_id=entity_id,
        canonical_name=txn.cpy_name,
        entity_type="INTERNAL_CUSTOMER",
        is_hsbc_customer=True,
        hsbc_customer_id=txn.cpy_hsbc_customer_id,
        raw_name_variants=[txn.cpy_name],
        match_confidence=1.0,
        first_seen_date=seen_date,
        last_seen_date=seen_date,
        created_at=now,
        last_updated_at=now,
    )


def _resolve_external_mention(
    mention: _Mention,
    by_id: dict[str, CanonicalEntity],
    external_candidates: list[CanonicalEntity],
    touched: dict[str, CanonicalEntity],
    now: datetime,
) -> CanonicalEntity:
    match = _best_match(mention, external_candidates)
    if match is not None:
        entity, weight = match
        entity = _merge_mention_into_entity(entity, mention, weight, now)
    else:
        entity = _new_external_entity(mention, now)
        external_candidates.append(entity)
    by_id[entity.canonical_entity_id] = entity
    touched[entity.canonical_entity_id] = entity
    return entity


def resolve_mentions(
    transactions: list[Transaction],
    existing_entities: list[CanonicalEntity],
    correspondent_legs: Optional[list[CorrespondentTransaction]] = None,
    now: Optional[datetime] = None,
) -> tuple[list[CanonicalEntity], dict[str, str]]:
    """Resolve every transaction's counterparty mention, plus every correspondent
    leg's originator/beneficiary mention, to a canonical entity.

    `correspondent_legs` rows reveal parties HSBC never sees as an ordinary
    transaction counterparty (e.g. a correspondent-forwarded intermediate hop) — their
    originator_name/beneficiary_name are fed through the exact same Fellegi-Sunter
    matching path as any other external mention, never trusting the correspondent
    file's own (untrustworthy, non-runtime-shaped) canonical_entity_id columns. This
    is what collapses a name variant that only ever appears in a correspondent leg
    (e.g. "CRESTLINE GLBL FZE LLC") onto the same entity as its transaction-side
    spelling ("Crestline Global FZE").

    Returns (touched_entities, transaction_id -> canonical_entity_id). `touched_entities`
    contains every entity that was matched or newly created during this call — callers
    upsert all of them (upsert is idempotent, so re-touching an unchanged entity is safe).
    Correspondent-party resolution can be reconstructed afterwards from the returned
    entities via `build_correspondent_party_entity_map`, mirroring how
    `build_txn_to_entity_map` reconstructs transaction resolution.
    """
    now = now or datetime.now(timezone.utc)
    correspondent_legs = correspondent_legs or []
    by_id: dict[str, CanonicalEntity] = {e.canonical_entity_id: e for e in existing_entities}
    external_candidates: list[CanonicalEntity] = [
        e for e in existing_entities if not e.is_hsbc_customer
    ]

    touched: dict[str, CanonicalEntity] = {}
    txn_to_entity: dict[str, str] = {}

    for txn in transactions:
        if txn.cpy_is_hsbc_customer and txn.cpy_hsbc_customer_id:
            entity = _resolve_internal(txn, by_id, now)
            by_id[entity.canonical_entity_id] = entity
            touched[entity.canonical_entity_id] = entity
            txn_to_entity[txn.transaction_id] = entity.canonical_entity_id
            continue

        mention = _Mention.from_transaction(txn)
        entity = _resolve_external_mention(mention, by_id, external_candidates, touched, now)
        txn_to_entity[txn.transaction_id] = entity.canonical_entity_id

    for leg in correspondent_legs:
        for side in ("ORIGINATOR", "BENEFICIARY"):
            mention = _Mention.from_correspondent_party(leg, side)
            _resolve_external_mention(mention, by_id, external_candidates, touched, now)

    return list(touched.values()), txn_to_entity


def build_txn_to_entity_map(transactions: list[Transaction], entities: list[CanonicalEntity]) -> dict[str, str]:
    """Reconstructs transaction_id -> canonical_entity_id from a final entities list
    alone (no re-fuzzy-matching needed — raw_name_variants already record every exact
    raw name that was resolved to each entity). Used by pipeline_graph nodes that run
    after entity_consolidation, so PipelineState doesn't need this mapping as an extra
    key beyond what CLAUDE.md's schema specifies.
    """
    variant_to_id = {variant: e.canonical_entity_id for e in entities for variant in e.raw_name_variants}
    mapping: dict[str, str] = {}
    for txn in transactions:
        if txn.cpy_is_hsbc_customer and txn.cpy_hsbc_customer_id:
            mapping[txn.transaction_id] = _internal_entity_id(txn.cpy_hsbc_customer_id)
        elif txn.cpy_name in variant_to_id:
            mapping[txn.transaction_id] = variant_to_id[txn.cpy_name]
    return mapping


def build_correspondent_party_entity_map(
    correspondent_legs: list[CorrespondentTransaction], entities: list[CanonicalEntity]
) -> dict[str, str]:
    """Reconstructs (correspondent_txn_id, "ORIGINATOR"|"BENEFICIARY") -> canonical_entity_id
    from a final entities list alone, exactly mirroring build_txn_to_entity_map's
    variant-membership reconstruction — used by pipeline nodes that run after entity
    consolidation. Keyed by "{correspondent_txn_id}:{side}" so both sides of the same
    leg can resolve to different entities.
    """
    variant_to_id = {variant: e.canonical_entity_id for e in entities for variant in e.raw_name_variants}
    mapping: dict[str, str] = {}
    for leg in correspondent_legs:
        if leg.originator_name in variant_to_id:
            mapping[f"{leg.correspondent_txn_id}:ORIGINATOR"] = variant_to_id[leg.originator_name]
        if leg.beneficiary_name in variant_to_id:
            mapping[f"{leg.correspondent_txn_id}:BENEFICIARY"] = variant_to_id[leg.beneficiary_name]
    return mapping
