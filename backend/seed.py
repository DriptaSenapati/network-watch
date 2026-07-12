"""Seed the 5 base collections from data/*.xlsx into the local SQLite datastore.

Run once at project setup: `python -m backend.seed` (from the project root, with
the venv active). Idempotent — re-running upserts on primary key rather than
blind-inserting, so it's safe to run again after fixing a data issue. Also invoked
automatically by `backend.datastore.client.ensure_database_ready()` on first run
against an empty database, so this rarely needs to be run by hand.

Data hygiene (per CLAUDE.md):
  - Boolean-like values (TRUE/FALSE, Y/N, Yes/No, 1/0) are coerced to Python bool
    explicitly; anything unrecognized raises rather than silently defaulting.
  - Empty strings, "N/A", "NA", "-", and whitespace-only cells become None.
  - Every column is read as dtype=str so Excel never strips leading zeros or
    coerces IDs to floats; numeric/bool fields are cast afterwards based on the
    target Pydantic model's own field types (single source of truth — no
    duplicated per-field type lists here).
  - Dates/times/datetimes are left as their original ISO strings; Pydantic v2
    parses ISO 8601 natively into date/time/datetime objects on validation.

This module must never touch any of the 10 runtime collections — those are
pipeline output only.
"""
from __future__ import annotations

import typing
from pathlib import Path
from typing import Optional, Type, TypeVar

import pandas as pd
from pydantic import BaseModel

from backend.datastore import repository
from backend.models.base import Alert, Case, CorrespondentTransaction, Customer, Transaction

DATA_DIR = Path(__file__).resolve().parent.parent / "data"

_NULL_MARKERS = {"", "N/A", "NA", "-", "NULL", "NONE"}
_BOOL_MAP = {
    "TRUE": True, "FALSE": False,
    "Y": True, "N": False,
    "YES": True, "NO": False,
    "1": True, "0": False,
}

M = TypeVar("M", bound=BaseModel)


def _normalize_null(value: object) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, float) and pd.isna(value):
        return None
    if isinstance(value, str):
        stripped = value.strip()
        if stripped.upper() in _NULL_MARKERS:
            return None
        return stripped
    return value  # type: ignore[return-value]


def _coerce_bool(value: str, field_name: str) -> bool:
    key = value.strip().upper()
    if key not in _BOOL_MAP:
        raise ValueError(f"Unrecognized boolean value {value!r} for field {field_name!r}")
    return _BOOL_MAP[key]


def _unwrap_optional(annotation: object) -> object:
    if typing.get_origin(annotation) is typing.Union:
        args = [a for a in typing.get_args(annotation) if a is not type(None)]
        if len(args) == 1:
            return args[0]
    return annotation


def _row_to_kwargs(model_cls: Type[M], raw_row: dict) -> dict:
    kwargs: dict = {}
    for field_name, field in model_cls.model_fields.items():
        value = _normalize_null(raw_row.get(field_name))
        base_type = _unwrap_optional(field.annotation)
        if value is not None:
            if base_type is bool:
                value = _coerce_bool(value, field_name)
            elif base_type is int:
                value = int(float(value))
            elif base_type is float:
                value = float(value)
            # str / date / time / datetime: pass the ISO string through as-is,
            # Pydantic v2 parses date/time/datetime natively on validation.
        kwargs[field_name] = value
    return kwargs


def _load_rows(filename: str) -> list[dict]:
    df = pd.read_excel(DATA_DIR / filename, dtype=str)
    return df.to_dict(orient="records")


def seed_customers() -> int:
    count = 0
    for raw_row in _load_rows("CUSTOMERS.xlsx"):
        customer = Customer(**_row_to_kwargs(Customer, raw_row))
        repository.upsert_customer(customer)
        count += 1
    return count


def seed_transactions() -> int:
    count = 0
    for raw_row in _load_rows("TRANSACTIONS.xlsx"):
        transaction = Transaction(**_row_to_kwargs(Transaction, raw_row))
        repository.upsert_transaction(transaction)
        count += 1
    return count


def seed_correspondent_transactions() -> int:
    count = 0
    for raw_row in _load_rows("CORRESPONDENT_TRANSACTIONS.xlsx"):
        leg = CorrespondentTransaction(**_row_to_kwargs(CorrespondentTransaction, raw_row))
        repository.upsert_correspondent_transaction(leg)
        count += 1
    return count


def seed_cases() -> int:
    count = 0
    for raw_row in _load_rows("CASES.xlsx"):
        case = Case(**_row_to_kwargs(Case, raw_row))
        repository.upsert_case(case)
        count += 1
    return count


def seed_alerts() -> int:
    count = 0
    for raw_row in _load_rows("ALERTS.xlsx"):
        alert = Alert(**_row_to_kwargs(Alert, raw_row))
        repository.upsert_alert(alert)
        count += 1
    return count


def main() -> None:
    # Order matters only for readability here — each collection is independent
    # at seed time (referential integrity between them is not enforced by Mongo).
    n_customers = seed_customers()
    n_transactions = seed_transactions()
    n_correspondent_transactions = seed_correspondent_transactions()
    n_cases = seed_cases()
    n_alerts = seed_alerts()
    print(f"Seeded customers={n_customers} transactions={n_transactions} "
          f"correspondent_transactions={n_correspondent_transactions} "
          f"cases={n_cases} alerts={n_alerts}")


if __name__ == "__main__":
    main()
