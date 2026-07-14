"""Pydantic models mirroring the 5 base collections seeded from data/*.xlsx.

Field names, types, and nullability follow CLAUDE.md's schema tables exactly.
Every module imports these — do not fork local copies.
"""
from __future__ import annotations

from datetime import date, datetime, time
from typing import Optional

from pydantic import BaseModel


class Case(BaseModel):
    case_id: str
    customer_id: str
    case_reference: str
    case_type: str
    # The current CASES.xlsx sheet leaves this blank on at least one row (a real
    # gap in the source data, not a pipeline defect) — relaxed to nullable rather
    # than fabricating a typology label, same precedent as customer_lifetime_cases/
    # customer_lifetime_sars below.
    case_subtype: Optional[str] = None
    case_source: str
    case_priority: str
    case_jurisdiction: str
    case_open_date: date
    case_due_date: date
    case_close_date: Optional[date] = None
    case_duration_days: Optional[int] = None
    sla_breached_flag: bool
    dra_trigger_score: int
    dra_trigger_score_band: str
    dra_trigger_date: date
    dra_model_version: str
    dra_lookback_days: int
    dra_previous_score: Optional[int] = None
    dra_score_delta: Optional[int] = None
    dra_primary_driver: Optional[str] = None
    total_alerts: int
    review_period_start: date
    review_period_end: date
    assigned_investigator_id: Optional[str] = None
    assigned_team: Optional[str] = None
    assigned_date: Optional[date] = None
    escalated_flag: bool
    case_status: str
    investigator_decision: Optional[str] = None
    case_disposition: Optional[str] = None
    sar_reference_number: Optional[str] = None
    # Both genuinely absent/blank in the current seed data (customer_lifetime_cases
    # has no column at all; customer_lifetime_sars is blank on every row) — relaxed
    # to Optional rather than fabricating a value.
    customer_lifetime_cases: Optional[int] = None
    customer_lifetime_sars: Optional[int] = None
    previous_case_id: Optional[str] = None
    # New column in the seed data; not wired into any linkage logic today —
    # list_cases_for_customer() already finds all of a customer's other cases
    # regardless of this flag. Captured for fidelity only.
    prev_case_flag: Optional[bool] = None
    created_at: datetime
    last_updated_at: datetime


class Transaction(BaseModel):
    transaction_id: str
    customer_id: str
    transaction_date: date
    transaction_time: time
    value_date: date
    transaction_type: str
    transaction_channel: str
    debit_credit_indicator: str
    transaction_status: str
    transaction_amount: float
    transaction_currency: str
    amount_usd: float
    exchange_rate: Optional[float] = None
    exchange_rate_date: Optional[date] = None
    charges_amount: Optional[float] = None
    charges_currency: Optional[str] = None
    cpy_name: str
    cpy_account_number: Optional[str] = None
    cpy_bank_bic: Optional[str] = None
    cpy_bank_name: Optional[str] = None
    cpy_bank_country: Optional[str] = None
    cpy_account_country: Optional[str] = None
    cpy_is_hsbc_customer: bool
    cpy_hsbc_customer_id: Optional[str] = None
    originating_country: str
    destination_country: str
    intermediary_bank_bic: Optional[str] = None
    intermediary_bank_name: Optional[str] = None
    intermediary_bank_country: Optional[str] = None
    payment_route: Optional[str] = None
    transaction_reference: Optional[str] = None
    transaction_narrative: Optional[str] = None
    narrative_language: Optional[str] = None
    narrative_risk_keywords: Optional[str] = None
    high_value_flag: bool
    round_number_flag: bool
    high_risk_country_flag: bool
    fatf_blacklist_country_flag: bool
    fatf_greylist_country_flag: bool
    new_counterparty_flag: bool
    unusual_channel_flag: bool
    unusual_time_flag: bool
    cash_transaction_flag: bool
    threshold_proximity_flag: bool
    rejected_flag: bool
    rejection_reason: Optional[str] = None
    swift_message_type: Optional[str] = None
    swift_uetr: Optional[str] = None
    swift_sender_bic: Optional[str] = None
    swift_receiver_bic: Optional[str] = None
    ordering_institution: Optional[str] = None
    ultimate_beneficiary: Optional[str] = None
    ultimate_beneficiary_country: Optional[str] = None
    cash_transaction_type: Optional[str] = None
    cash_branch_id: Optional[str] = None
    cash_branch_city: Optional[str] = None
    cash_depositor_name: Optional[str] = None
    cash_depositor_id_type: Optional[str] = None
    cash_depositor_id_number: Optional[str] = None
    internal_from_account: Optional[str] = None
    internal_to_account: Optional[str] = None
    internal_from_customer_id: Optional[str] = None
    internal_to_customer_id: Optional[str] = None
    belongs_to_pattern: bool
    pattern_count: int
    ingestion_timestamp: datetime
    source_system: str
    created_at: datetime
    last_updated_at: datetime
    # True when a matching row exists in `correspondent_transactions` carrying the
    # TRUE originator/beneficiary of this leg (only known via SWIFT gpi cover-payment
    # tracking, not visible on this row's own cpy_* fields) — see CorrespondentTransaction.
    has_correspondent_leg: bool


class CorrespondentTransaction(BaseModel):
    """Populates the `correspondent_transactions` base collection (5th, seeded from
    CORRESPONDENT_TRANSACTIONS.xlsx). One row per transaction flagged
    has_correspondent_leg=True on the `transactions` collection, revealing the true
    originator/beneficiary of a correspondent/cover payment leg that HSBC does not see
    as an ordinary transaction row (the intermediate party is typically not an HSBC
    customer).

    originator_canonical_entity_id / beneficiary_canonical_entity_id are carried
    through for traceability only — they are NOT trustworthy foreign keys into
    canonical_entities (that table's IDs are generated at pipeline runtime, never in
    this shape). Every consumer must re-resolve originator_name/beneficiary_name
    through entity consolidation, same as any other raw counterparty mention.
    """

    correspondent_txn_id: str
    source_transaction_id: str
    pattern_id: Optional[str] = None
    swift_uetr: Optional[str] = None
    originator_name: str
    originator_account_number: Optional[str] = None
    originator_bank_bic: Optional[str] = None
    originator_bank_name: Optional[str] = None
    originator_bank_country: Optional[str] = None
    originator_canonical_entity_id: Optional[str] = None
    beneficiary_name: str
    beneficiary_account_number: Optional[str] = None
    beneficiary_bank_bic: Optional[str] = None
    beneficiary_bank_name: Optional[str] = None
    beneficiary_bank_country: Optional[str] = None
    beneficiary_canonical_entity_id: Optional[str] = None
    transaction_date: date
    transaction_amount: float
    transaction_currency: str
    amount_usd: float
    swift_message_type: Optional[str] = None
    transaction_narrative: Optional[str] = None
    visibility_reason: Optional[str] = None
    belongs_to_pattern: bool
    created_at: datetime


class Alert(BaseModel):
    alert_id: str
    case_id: str
    customer_id: str
    transaction_id: str
    # ALERTS.xlsx leaves these blank on at least one row (a real gap in the source
    # data) — relaxed to nullable rather than fabricating text, same precedent as
    # Case.case_subtype. Consumers that call .lower() on alert_type (pattern
    # detection's DRA-corroboration match) must None-guard first.
    alert_type: Optional[str] = None
    alert_source: str
    alert_status: str
    alert_score: int
    alert_date: date
    alert_narrative: Optional[str] = None
    transaction_amount: float
    transaction_currency: str
    transaction_date: date
    counterparty_name: str
    counterparty_country: str
    rule_id: str
    rule_description: Optional[str] = None
    created_at: datetime


class Customer(BaseModel):
    customer_id: str
    full_name: str
    customer_type: str

    # Individual-only (null for Corporate)
    date_of_birth: Optional[date] = None
    gender: Optional[str] = None
    # Marked non-nullable in CLAUDE.md's field table, but real seed data leaves
    # this null for Corporate customers (they have country_of_incorporation
    # instead) — nullable here to match actual data.
    nationality: Optional[str] = None
    national_id_type: Optional[str] = None
    national_id_number: Optional[str] = None
    country_of_residence: str
    city_of_residence: Optional[str] = None
    residential_address: Optional[str] = None
    occupation: Optional[str] = None
    employer_name: Optional[str] = None
    annual_income_usd: Optional[float] = None

    source_of_wealth: str
    customer_segment: str
    onboarding_date: date
    onboarding_channel: str
    relationship_manager_id: Optional[str] = None
    kyc_status: str
    kyc_review_date: date
    kyc_next_due_date: date
    kyc_completeness_score: float
    customer_risk_rating: str
    risk_rating_date: date
    pep_flag: bool
    pep_category: Optional[str] = None
    pep_position: Optional[str] = None
    pep_country: Optional[str] = None
    sanctions_flag: bool
    adverse_media_flag: bool
    adverse_media_summary: Optional[str] = None
    internal_watchlist_flag: bool
    account_open_date: date
    account_status: str
    relation_start_date: date
    relationship_status: str
    relationship_end_date: Optional[date] = None
    relationship_exit_date: Optional[date] = None
    relationship_exit_reason: Optional[str] = None
    created_at: datetime
    last_updated_at: datetime

    # Corporate-only (null for Individual)
    registration_number: Optional[str] = None
    date_of_incorporation: Optional[date] = None
    country_of_incorporation: Optional[str] = None
    legal_entity_type: Optional[str] = None
    registered_address: Optional[str] = None
    registered_address_country: Optional[str] = None
    registered_address_type: Optional[str] = None
    operating_address: Optional[str] = None
    operating_address_country: Optional[str] = None
    address_mismatch_flag: Optional[bool] = None
    industry_code: Optional[str] = None
    industry_code_type: Optional[str] = None
    business_description: Optional[str] = None
    business_commenced_date: Optional[date] = None
    annual_turnover_usd: Optional[float] = None
    number_of_employees: Optional[int] = None
    website: Optional[str] = None
    number_of_directors: Optional[int] = None
    director_names: Optional[str] = None
    number_of_shareholders: Optional[int] = None
    shareholder_names_and_pct: Optional[str] = None
    ownership_structure_type: Optional[str] = None
    ownership_transparency_flag: Optional[bool] = None
    shell_company_flag: Optional[bool] = None
    shell_company_score: Optional[float] = None
    shell_reason_no_employees: Optional[bool] = None
    shell_reason_virtual_office: Optional[bool] = None
    shell_reason_no_verifiable_revenue: Optional[bool] = None
    shell_reason_newly_incorporated: Optional[bool] = None
    shell_reason_secrecy_jurisdiction: Optional[bool] = None
    shell_reason_no_online_presence: Optional[bool] = None
    regulated_entity_flag: Optional[bool] = None
    regulator_name: Optional[str] = None
    license_number: Optional[str] = None
    regulatory_sanction_flag: Optional[bool] = None
    regulatory_sanction_detail: Optional[str] = None
