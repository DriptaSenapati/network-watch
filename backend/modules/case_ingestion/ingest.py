"""Case Ingestion — loads the customer profile and initializes the case workspace.

Pure logic: takes already-fetched Case/Customer/Transaction data as arguments and
returns the windowed transaction set plus the initial PipelineState. The actual
MongoDB reads happen in the pipeline_graph node wrapper via datastore/repository.py
— this module never imports pymongo.

Downstream impact: every later module reads `transactions` off the resulting
PipelineState rather than re-querying Mongo directly, so the 6-month lookback
window is applied exactly once, here.
"""
from __future__ import annotations

from datetime import date

from dateutil.relativedelta import relativedelta

from backend.models.base import Case, Customer, Transaction
from backend.models.pipeline_state import PipelineState


def compute_lookback_window(reference_date: date, lookback_months: int) -> tuple[date, date]:
    window_start = reference_date - relativedelta(months=lookback_months)
    return window_start, reference_date


def filter_transactions_by_window(
    transactions: list[Transaction], window_start: date, window_end: date
) -> list[Transaction]:
    return [
        txn for txn in transactions
        if window_start <= txn.transaction_date <= window_end
    ]


def ingest_case(
    case: Case,
    customer: Customer,
    all_customer_transactions: list[Transaction],
    history_lookback_months: int,
) -> PipelineState:
    window_start, window_end = compute_lookback_window(case.dra_trigger_date, history_lookback_months)
    windowed = filter_transactions_by_window(all_customer_transactions, window_start, window_end)

    return PipelineState(
        case_id=case.case_id,
        customer_id=customer.customer_id,
        transactions=windowed,
        canonical_entities=[],
        enrichment={},
        patterns=[],
        graph_nodes=[],
        graph_edges=[],
        network_summary=None,
        score_breakdown=None,
        recommendation=None,
    )
