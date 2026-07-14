"""Typed get/set functions per logical collection, backed by a local SQLite file
where every collection is a real table with one column per model field.

This is the ONLY module in backend/ allowed to touch the raw SQLite connection
(besides datastore/client.py, which this module wraps). No module outside
backend/datastore/ may touch sqlite3 directly — go through the functions here
instead, so the storage layer can change without touching business logic.

Serialization convention: every document is written via `model.model_dump(mode="json")`,
which gives one JSON-safe value per field — `date`/`time`/`datetime` fields become
ISO-8601 strings (per CLAUDE.md's data-hygiene rule to pick one date representation and
apply it everywhere), and fields with no native SQLite column type (list/dict/nested
model — see client.container_fields) are JSON-encoded into their own TEXT column.
Reads reverse this and reconstruct the Pydantic model via `model_validate`.
"""
from __future__ import annotations

import json
from typing import Optional, Type, TypeVar

from pydantic import BaseModel

from backend.datastore.client import container_fields, get_connection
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

M = TypeVar("M", bound=BaseModel)


def _build_where(filter_: dict) -> tuple[str, list]:
    """Translate a small Mongo-style filter dict ({field: value}, {field: {"$gte": v}},
    {"$ne": v}, {"$in": [...]}) into a SQL WHERE clause + params. `field` is always a
    real column name now, so no per-collection resolution is needed."""
    clauses: list[str] = []
    params: list = []
    for field, condition in filter_.items():
        column = f'"{field}"'
        if isinstance(condition, dict):
            for op, value in condition.items():
                if op == "$gte":
                    clauses.append(f"{column} >= ?")
                    params.append(value)
                elif op == "$ne":
                    clauses.append(f"{column} != ?")
                    params.append(value)
                elif op == "$in":
                    placeholders = ", ".join("?" for _ in value)
                    clauses.append(f"{column} IN ({placeholders})")
                    params.extend(value)
                else:
                    raise ValueError(f"Unsupported filter operator: {op}")
        else:
            clauses.append(f"{column} = ?")
            params.append(condition)
    return (" AND ".join(clauses) if clauses else "1=1"), params


def _row_to_doc(row, model_cls: Type[BaseModel]) -> dict:
    container = container_fields(model_cls)
    doc = {}
    for key in row.keys():
        value = row[key]
        doc[key] = json.loads(value) if (key in container and value is not None) else value
    return doc


def _upsert(collection_name: str, key_field: str, model: BaseModel) -> None:
    doc = model.model_dump(mode="json")
    container = container_fields(type(model))
    columns = list(doc.keys())
    values = [json.dumps(doc[c]) if (c in container and doc[c] is not None) else doc[c] for c in columns]
    quoted_columns = ", ".join(f'"{c}"' for c in columns)
    placeholders = ", ".join("?" for _ in columns)
    update_clause = ", ".join(f'"{c}"=excluded."{c}"' for c in columns if c != key_field)
    sql = (
        f'INSERT INTO {collection_name} ({quoted_columns}) VALUES ({placeholders}) '
        f'ON CONFLICT("{key_field}") DO UPDATE SET {update_clause}'
    )
    conn = get_connection()
    conn.execute(sql, values)
    conn.commit()


def _find_one(collection_name: str, filter_: dict, model_cls: Type[M]) -> Optional[M]:
    where_sql, params = _build_where(filter_)
    conn = get_connection()
    row = conn.execute(f"SELECT * FROM {collection_name} WHERE {where_sql} LIMIT 1", params).fetchone()
    return model_cls.model_validate(_row_to_doc(row, model_cls)) if row else None


def _find_many(collection_name: str, filter_: dict, model_cls: Type[M]) -> list[M]:
    where_sql, params = _build_where(filter_)
    conn = get_connection()
    rows = conn.execute(f"SELECT * FROM {collection_name} WHERE {where_sql}", params).fetchall()
    return [model_cls.model_validate(_row_to_doc(r, model_cls)) for r in rows]


def _find_values(collection_name: str, column: str, filter_: dict) -> list[str]:
    where_sql, params = _build_where(filter_)
    conn = get_connection()
    rows = conn.execute(f'SELECT "{column}" FROM {collection_name} WHERE {where_sql}', params).fetchall()
    return [r[column] for r in rows]


def _delete_many(collection_name: str, filter_: dict) -> None:
    where_sql, params = _build_where(filter_)
    conn = get_connection()
    conn.execute(f"DELETE FROM {collection_name} WHERE {where_sql}", params)
    conn.commit()


# ---------------------------------------------------------------------------
# Base collections (seeded from Excel; read-heavy at pipeline runtime)
# ---------------------------------------------------------------------------

def upsert_customer(customer: Customer) -> None:
    _upsert("customers", "customer_id", customer)


def get_customer(customer_id: str) -> Optional[Customer]:
    return _find_one("customers", {"customer_id": customer_id}, Customer)


def upsert_transaction(transaction: Transaction) -> None:
    _upsert("transactions", "transaction_id", transaction)


def get_transaction(transaction_id: str) -> Optional[Transaction]:
    return _find_one("transactions", {"transaction_id": transaction_id}, Transaction)


def list_transactions_for_customer(
    customer_id: str, since_date_iso: Optional[str] = None
) -> list[Transaction]:
    filter_: dict = {"customer_id": customer_id}
    if since_date_iso:
        filter_["transaction_date"] = {"$gte": since_date_iso}
    return _find_many("transactions", filter_, Transaction)


def list_transactions_by_counterparty_name(cpy_name: str) -> list[Transaction]:
    return _find_many("transactions", {"cpy_name": cpy_name}, Transaction)


def upsert_correspondent_transaction(leg: CorrespondentTransaction) -> None:
    _upsert("correspondent_transactions", "correspondent_txn_id", leg)


def get_correspondent_transaction(correspondent_txn_id: str) -> Optional[CorrespondentTransaction]:
    return _find_one(
        "correspondent_transactions", {"correspondent_txn_id": correspondent_txn_id}, CorrespondentTransaction
    )


def list_correspondent_legs_by_source_transaction_id(source_transaction_id: str) -> list[CorrespondentTransaction]:
    return _find_many(
        "correspondent_transactions", {"source_transaction_id": source_transaction_id}, CorrespondentTransaction
    )


def list_correspondent_legs_for_transactions(transaction_ids: list[str]) -> list[CorrespondentTransaction]:
    if not transaction_ids:
        return []
    return _find_many(
        "correspondent_transactions", {"source_transaction_id": {"$in": transaction_ids}}, CorrespondentTransaction
    )


def upsert_case(case: Case) -> None:
    _upsert("cases", "case_id", case)


def get_case(case_id: str) -> Optional[Case]:
    return _find_one("cases", {"case_id": case_id}, Case)


def list_cases_for_customer(customer_id: str, exclude_case_id: Optional[str] = None) -> list[Case]:
    filter_: dict = {"customer_id": customer_id}
    if exclude_case_id:
        filter_["case_id"] = {"$ne": exclude_case_id}
    return _find_many("cases", filter_, Case)


def list_cases(status: Optional[str] = None) -> list[Case]:
    filter_: dict = {"case_status": status} if status else {}
    cases = _find_many("cases", filter_, Case)
    return sorted(cases, key=lambda c: c.case_open_date)


def upsert_alert(alert: Alert) -> None:
    _upsert("alerts", "alert_id", alert)


def list_alerts_for_case(case_id: str) -> list[Alert]:
    return _find_many("alerts", {"case_id": case_id}, Alert)


# ---------------------------------------------------------------------------
# Runtime collections (populated during pipeline execution)
# ---------------------------------------------------------------------------

def upsert_canonical_entity(entity: CanonicalEntity) -> None:
    _upsert("canonical_entities", "canonical_entity_id", entity)


def get_canonical_entity(canonical_entity_id: str) -> Optional[CanonicalEntity]:
    return _find_one(
        "canonical_entities", {"canonical_entity_id": canonical_entity_id}, CanonicalEntity
    )


def list_canonical_entities() -> list[CanonicalEntity]:
    """Full registry — entity_consolidation matches new mentions against this first."""
    return _find_many("canonical_entities", {}, CanonicalEntity)


def upsert_enrichment(enrichment: CounterpartyEnrichment) -> None:
    _upsert("counterparty_enrichment", "canonical_entity_id", enrichment)


def get_enrichment(canonical_entity_id: str) -> Optional[CounterpartyEnrichment]:
    return _find_one(
        "counterparty_enrichment", {"canonical_entity_id": canonical_entity_id}, CounterpartyEnrichment
    )


def upsert_pattern(pattern: PatternRecord) -> None:
    _upsert("patterns", "pattern_id", pattern)


def list_patterns_for_case(case_id: str) -> list[PatternRecord]:
    return _find_many("patterns", {"case_id": case_id}, PatternRecord)


def delete_patterns_and_bridges_for_case(case_id: str) -> None:
    """Pattern/bridge IDs are freshly generated every pipeline run (they aren't
    stable content-based keys like canonical_entity_id), so re-running the pipeline
    for a case must clear its previous pattern output first or duplicates accumulate."""
    pattern_ids = _find_values("patterns", "pattern_id", {"case_id": case_id})
    if pattern_ids:
        _delete_many("pattern_transaction_bridge", {"pattern_id": {"$in": pattern_ids}})
    _delete_many("patterns", {"case_id": case_id})


def upsert_pattern_transaction_bridge(bridge: PatternTransactionBridge) -> None:
    _upsert("pattern_transaction_bridge", "bridge_id", bridge)


def list_bridges_for_pattern(pattern_id: str) -> list[PatternTransactionBridge]:
    return _find_many("pattern_transaction_bridge", {"pattern_id": pattern_id}, PatternTransactionBridge)


def list_prior_network_links(canonical_entity_ids: list[str], exclude_case_id: str) -> list[tuple[Case, str]]:
    """Network-level (cross-case) prior-case linkage: finds other cases whose
    already-persisted network contains a node for any of the given canonical entity
    IDs — the entity registry persisting across cases (per CLAUDE.md) is the join
    key. Returns (prior_case, canonical_entity_id) pairs, one per distinct
    (case, entity) match, for network_construction to attribute onto the right node
    in *this* case's own graph."""
    if not canonical_entity_ids:
        return []
    matches = _find_many(
        "network_graph_nodes",
        {"canonical_entity_id": {"$in": canonical_entity_ids}, "case_id": {"$ne": exclude_case_id}},
        GraphNode,
    )
    seen: set[tuple[str, str]] = set()
    links: list[tuple[Case, str]] = []
    cases_by_id: dict[str, Optional[Case]] = {}
    for node in matches:
        key = (node.case_id, node.canonical_entity_id or "")
        if key in seen or not node.canonical_entity_id:
            continue
        seen.add(key)
        if node.case_id not in cases_by_id:
            cases_by_id[node.case_id] = get_case(node.case_id)
        prior_case = cases_by_id[node.case_id]
        if prior_case is not None:
            links.append((prior_case, node.canonical_entity_id))
    return links


def upsert_graph_node(node: GraphNode) -> None:
    _upsert("network_graph_nodes", "node_id", node)


def list_graph_nodes_for_case(case_id: str) -> list[GraphNode]:
    return _find_many("network_graph_nodes", {"case_id": case_id}, GraphNode)


def delete_graph_nodes_for_case(case_id: str) -> None:
    _delete_many("network_graph_nodes", {"case_id": case_id})


def upsert_graph_edge(edge: GraphEdge) -> None:
    _upsert("network_graph_edges", "edge_id", edge)


def list_graph_edges_for_case(case_id: str) -> list[GraphEdge]:
    return _find_many("network_graph_edges", {"case_id": case_id}, GraphEdge)


def delete_graph_edges_for_case(case_id: str) -> None:
    _delete_many("network_graph_edges", {"case_id": case_id})


def upsert_case_network_summary(summary: CaseNetworkSummary) -> None:
    _upsert("case_network_summary", "case_id", summary)


def get_case_network_summary(case_id: str) -> Optional[CaseNetworkSummary]:
    return _find_one("case_network_summary", {"case_id": case_id}, CaseNetworkSummary)


def upsert_ai_recommendation(recommendation: AIRecommendation) -> None:
    _upsert("ai_recommendations", "recommendation_id", recommendation)


def get_ai_recommendation_for_case(case_id: str) -> Optional[AIRecommendation]:
    return _find_one("ai_recommendations", {"case_id": case_id}, AIRecommendation)


def delete_ai_recommendation_for_case(case_id: str) -> None:
    """recommendation_id is freshly generated every run — clear the previous
    recommendation for this case first so re-runs don't accumulate duplicates."""
    _delete_many("ai_recommendations", {"case_id": case_id})


def upsert_sar_filing(filing: SarFiling) -> None:
    _upsert("sar_filings", "sar_filing_id", filing)


def delete_sar_filing_for_case(case_id: str) -> None:
    """Also used to clean up a stale filing if a re-run's decision is no longer SAR."""
    _delete_many("sar_filings", {"case_id": case_id})


def get_sar_filing_for_case(case_id: str) -> Optional[SarFiling]:
    return _find_one("sar_filings", {"case_id": case_id}, SarFiling)


def insert_audit_entry(entry: AuditTrailEntry) -> None:
    """Append-only — audit_trail is a log, not an upsert target. Uses the same
    upsert path since audit_id is a freshly generated uuid per entry, so a
    primary-key collision is never expected."""
    _upsert("audit_trail", "audit_id", entry)


def list_audit_trail_for_case(case_id: str) -> list[AuditTrailEntry]:
    return _find_many("audit_trail", {"case_id": case_id}, AuditTrailEntry)


def upsert_chunk_embedding(embedding: ChunkEmbedding) -> None:
    _upsert("copilot_chunk_embeddings", "embedding_id", embedding)


def list_chunk_embeddings_for_case(case_id: str) -> list[ChunkEmbedding]:
    return _find_many("copilot_chunk_embeddings", {"case_id": case_id}, ChunkEmbedding)


def delete_chunk_embeddings_for_case(case_id: str) -> None:
    """Cleared and fully rewritten on every index_case() run — vectors are cheap
    to recompute in bulk but easy to get subtly stale if left to merge with a
    prior run's rows (e.g. a chunk_id that no longer exists this run)."""
    _delete_many("copilot_chunk_embeddings", {"case_id": case_id})


_RUNTIME_COLLECTIONS = (
    "canonical_entities", "counterparty_enrichment", "patterns", "pattern_transaction_bridge",
    "network_graph_nodes", "network_graph_edges", "case_network_summary", "ai_recommendations",
    "sar_filings", "audit_trail", "copilot_chunk_embeddings",
)


def clear_runtime_collections() -> None:
    """Wipes every runtime (non-seeded) collection — never the 5 base collections.
    For test isolation only: `canonical_entities` persisting across cases is a
    deliberate production feature (it's what makes cross-case linkage possible),
    but it means calibration tests must start from a known-empty runtime state or
    a stray entity from an unrelated manual run can pollute an assertion (e.g. the
    CROSS_CASE pattern proxy firing on leftover registry entries)."""
    conn = get_connection()
    for table in _RUNTIME_COLLECTIONS:
        conn.execute(f"DELETE FROM {table}")
    conn.commit()
