"""Local SQLite datastore: connection singleton, schema, and self-bootstrapping.

Runs entirely on a local file — no external database service required, since this
must run inside networks that can't reach a hosted database. Every logical
"collection" (the naming used throughout CLAUDE.md) is implemented as one real
SQLite table with one column per model field — the column list is derived directly
from each collection's Pydantic model (see COLLECTION_MODELS below), not hand-copied,
so the model stays the single source of truth and a table is always inspectable with
any ordinary SQL browser.

SQLite has no native array/object column type, so the handful of fields that are
genuinely a list or a nested model (e.g. GraphNode.watchlist_flags,
AIRecommendation.risky_entities) are stored as JSON text within their own single
column — everything else (the large majority of fields across every collection) is a
plain typed column (TEXT/INTEGER/REAL). Which fields need that treatment is derived
from each model's type annotations automatically, not hardcoded per collection.

Lazy singleton — the connection is opened (and the file/schema created) on first
use, not at import time.
"""
from __future__ import annotations

import os
import sqlite3
import typing
from functools import lru_cache
from pathlib import Path
from typing import Type

from dotenv import load_dotenv
from pydantic import BaseModel

from backend.models.base import Alert, Case, CorrespondentTransaction, Customer, Transaction
from backend.models.canonical_entity import CanonicalEntity
from backend.models.copilot import ChunkEmbedding
from backend.models.enrichment import (
    AuditTrailEntry,
    CounterpartyEnrichment,
    PatternTransactionBridge,
    SarFiling,
)
from backend.models.graph import GraphEdge, GraphNode
from backend.models.pattern import PatternRecord
from backend.models.scoring import AIRecommendation, CaseNetworkSummary

load_dotenv()

_PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
_DEFAULT_DB_PATH = str(_PROJECT_ROOT / "network_watch.db")

# collection name -> (Pydantic model, name of the field that is this table's primary key)
COLLECTION_MODELS: dict[str, tuple[Type[BaseModel], str]] = {
    "customers": (Customer, "customer_id"),
    "transactions": (Transaction, "transaction_id"),
    "correspondent_transactions": (CorrespondentTransaction, "correspondent_txn_id"),
    "cases": (Case, "case_id"),
    "alerts": (Alert, "alert_id"),
    "canonical_entities": (CanonicalEntity, "canonical_entity_id"),
    "counterparty_enrichment": (CounterpartyEnrichment, "canonical_entity_id"),
    "patterns": (PatternRecord, "pattern_id"),
    "pattern_transaction_bridge": (PatternTransactionBridge, "bridge_id"),
    "network_graph_nodes": (GraphNode, "node_id"),
    "network_graph_edges": (GraphEdge, "edge_id"),
    "case_network_summary": (CaseNetworkSummary, "case_id"),
    "ai_recommendations": (AIRecommendation, "recommendation_id"),
    "sar_filings": (SarFiling, "sar_filing_id"),
    "audit_trail": (AuditTrailEntry, "audit_id"),
    "copilot_chunk_embeddings": (ChunkEmbedding, "embedding_id"),
}

# collection name -> non-key fields worth a plain SQL index for the lookups
# repository.py actually performs. Purely a performance aid — every field is a real
# column regardless, so this list can grow without any other code changing.
SECONDARY_INDEXES: dict[str, list[str]] = {
    "transactions": ["customer_id", "cpy_name", "transaction_date"],
    "correspondent_transactions": ["source_transaction_id", "pattern_id"],
    "cases": ["customer_id"],
    "alerts": ["case_id"],
    "patterns": ["case_id"],
    "pattern_transaction_bridge": ["pattern_id"],
    "network_graph_nodes": ["case_id"],
    "network_graph_edges": ["case_id"],
    "ai_recommendations": ["case_id"],
    "sar_filings": ["case_id"],
    "audit_trail": ["case_id"],
    "copilot_chunk_embeddings": ["case_id"],
}


def _unwrap_optional(annotation: object) -> object:
    if typing.get_origin(annotation) is typing.Union:
        args = [a for a in typing.get_args(annotation) if a is not type(None)]
        if len(args) == 1:
            return args[0]
    return annotation


def _is_container_type(annotation: object) -> bool:
    """True for fields with no native SQLite column type: list, dict, or a nested
    Pydantic model — these are stored as JSON text in their own column."""
    base = _unwrap_optional(annotation)
    if typing.get_origin(base) in (list, dict):
        return True
    return isinstance(base, type) and issubclass(base, BaseModel)


def _sql_type(annotation: object) -> str:
    if _is_container_type(annotation):
        return "TEXT"  # JSON-encoded
    base = _unwrap_optional(annotation)
    if base is bool or base is int:
        return "INTEGER"
    if base is float:
        return "REAL"
    return "TEXT"  # str, date, time, datetime — stored as ISO strings


@lru_cache(maxsize=None)
def container_fields(model_cls: Type[BaseModel]) -> frozenset[str]:
    """Field names on `model_cls` that need JSON-encode-on-write / decode-on-read
    because SQLite has no array/object column type for them."""
    return frozenset(
        name for name, field in model_cls.model_fields.items()
        if _is_container_type(field.annotation)
    )


def _db_path() -> str:
    return os.environ.get("SQLITE_DB_PATH", _DEFAULT_DB_PATH)


def _create_schema(conn: sqlite3.Connection) -> None:
    for name, (model_cls, key_field) in COLLECTION_MODELS.items():
        columns = []
        for field_name, field in model_cls.model_fields.items():
            col_def = f'"{field_name}" {_sql_type(field.annotation)}'
            if field_name == key_field:
                # SQLite does not imply NOT NULL on a non-INTEGER PRIMARY KEY (unlike
                # the SQL standard) — spell it out, both for correctness and because
                # Prisma's introspection (frontend/prisma/schema.prisma) treats a
                # nullable primary key as "no valid unique identifier" and ignores
                # the whole model.
                col_def += " PRIMARY KEY NOT NULL"
            columns.append(col_def)
        conn.execute(f"CREATE TABLE IF NOT EXISTS {name} ({', '.join(columns)})")
        for idx_field in SECONDARY_INDEXES.get(name, []):
            conn.execute(f'CREATE INDEX IF NOT EXISTS idx_{name}_{idx_field} ON {name}("{idx_field}")')
    conn.commit()


@lru_cache(maxsize=1)
def get_connection() -> sqlite3.Connection:
    path = _db_path()
    Path(path).resolve().parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    # WAL mode: the frontend's Prisma client now also holds a connection to this
    # same file (see frontend/prisma/schema.prisma) — WAL lets that concurrent
    # reader/writer coexist with this process without SQLITE_BUSY errors.
    conn.execute("PRAGMA journal_mode=WAL")
    _create_schema(conn)
    return conn


def is_seed_data_present() -> bool:
    conn = get_connection()
    count = conn.execute("SELECT COUNT(*) FROM customers").fetchone()[0]
    return count > 0


def ensure_database_ready() -> None:
    """Create the SQLite file + schema if missing, and seed the base collections
    from data/*.xlsx if they're empty (file exists but customers table has no
    rows). Safe to call from any entrypoint — API startup, direct pipeline
    invocation, tests — it's a no-op once seed data is already present.
    """
    get_connection()  # creates the file + schema as a side effect if not present
    if not is_seed_data_present():
        from backend.seed import main as seed_main  # deferred: avoids a client<->seed import cycle
        seed_main()
