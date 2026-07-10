"""Counterparty Discovery & Enrichment — KYC/watchlist screening per canonical entity.

Internal (HSBC customer) entities are screened directly from their own `customers`
record — that data is authoritative and already collected at onboarding. External
entities have no KYC record in this dataset (no dedicated sanctions/PEP reference
file is seeded), so sanctions/PEP/adverse-media/internal-watchlist default to
unscreened (False/None) rather than fabricated. The one signal available for BOTH
internal and external entities is FATF grey/black-list country exposure, which is
derived by reusing the `fatf_greylist_country_flag` / `fatf_blacklist_country_flag`
already computed per-transaction at ingestion — never re-derived from a country list
of our own, per the "DRA/upstream flags are corroboration, not recomputed" principle.

Downstream impact: Risk Scoring reads this dict (keyed by canonical_entity_id) as the
primary source for the sanctions/PEP/adverse-media/internal-watchlist/fatf/kyc-gap
entity_signals. Pattern-derived signals (pattern_participant, unexplained_volume,
cash_intensity_anomaly) and prior-case signals are NOT computed here — they belong to
Pattern Detection / Network Construction / Risk Scoring, which see the case's specific
transaction pattern; this module only knows static, case-independent entity facts.
"""
from __future__ import annotations

from datetime import date, datetime, timezone
from typing import Optional

from backend.models.base import Customer, Transaction
from backend.models.canonical_entity import CanonicalEntity
from backend.models.enrichment import CounterpartyEnrichment

_PEP_TIER1_CATEGORIES = {"Direct"}
_PEP_TIER2_CATEGORIES = {"Associate", "Family"}


def _pep_tier(pep_category: Optional[str]) -> Optional[int]:
    if pep_category in _PEP_TIER1_CATEGORIES:
        return 1
    if pep_category in _PEP_TIER2_CATEGORIES:
        return 2
    return None


def _fatf_flag_for_entity(entity_transactions: list[Transaction]) -> Optional[str]:
    if any(t.fatf_blacklist_country_flag for t in entity_transactions):
        return "black"
    if any(t.fatf_greylist_country_flag for t in entity_transactions):
        return "grey"
    return None


def _kyc_gap(customer: Customer, as_of: date) -> bool:
    if customer.kyc_status != "Active":
        return True
    if customer.kyc_next_due_date < as_of:
        return True
    return False


def screen_entities(
    entities: list[CanonicalEntity],
    transactions_by_entity: dict[str, list[Transaction]],
    internal_customers: dict[str, Customer],
    as_of: date,
    now: Optional[datetime] = None,
) -> dict[str, CounterpartyEnrichment]:
    """internal_customers: hsbc_customer_id -> Customer, for every internal entity present."""
    now = now or datetime.now(timezone.utc)
    result: dict[str, CounterpartyEnrichment] = {}

    for entity in entities:
        entity_txns = transactions_by_entity.get(entity.canonical_entity_id, [])
        fatf_flag = _fatf_flag_for_entity(entity_txns)

        if entity.is_hsbc_customer and entity.hsbc_customer_id:
            customer = internal_customers.get(entity.hsbc_customer_id)
            if customer is None:
                # Referenced internal customer not resolvable — treat as unscreened
                # rather than guessing at their KYC/watchlist status.
                result[entity.canonical_entity_id] = CounterpartyEnrichment(
                    canonical_entity_id=entity.canonical_entity_id,
                    is_hsbc_customer=True,
                    hsbc_customer_id=entity.hsbc_customer_id,
                    fatf_country_flag=fatf_flag,
                    screened_at=now,
                )
                continue

            result[entity.canonical_entity_id] = CounterpartyEnrichment(
                canonical_entity_id=entity.canonical_entity_id,
                is_hsbc_customer=True,
                hsbc_customer_id=customer.customer_id,
                sanctions_flag=customer.sanctions_flag,
                sanctions_details="Sanctions flag on internal customer record" if customer.sanctions_flag else None,
                pep_flag=customer.pep_flag,
                pep_tier=_pep_tier(customer.pep_category) if customer.pep_flag else None,
                pep_details=customer.pep_position if customer.pep_flag else None,
                adverse_media_flag=customer.adverse_media_flag,
                adverse_media_severity="medium" if customer.adverse_media_flag else None,
                internal_watchlist_flag=customer.internal_watchlist_flag,
                fatf_country_flag=fatf_flag,
                kyc_status=customer.kyc_status,
                kyc_gap_flag=_kyc_gap(customer, as_of),
                screened_at=now,
            )
        else:
            result[entity.canonical_entity_id] = CounterpartyEnrichment(
                canonical_entity_id=entity.canonical_entity_id,
                is_hsbc_customer=False,
                hsbc_customer_id=None,
                fatf_country_flag=fatf_flag,
                kyc_status=None,
                kyc_gap_flag=False,
                screened_at=now,
            )

    return result
