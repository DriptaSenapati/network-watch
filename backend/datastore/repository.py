"""Typed get/set functions per MongoDB collection.

This is the ONLY module in backend/ allowed to import pymongo (besides
datastore/client.py, which this module wraps). No module outside backend/datastore/
may touch pymongo directly — go through the functions here instead, so the
collection layer can change without touching business logic.

Serialization convention: every document is written via `model.model_dump(mode="json")`,
so `date`/`time`/`datetime` fields are stored as ISO-8601 strings consistently across
every collection (per CLAUDE.md's data-hygiene rule to pick one date representation
and apply it everywhere). Reads reconstruct the Pydantic model via `model_validate`,
which parses those ISO strings back into native `date`/`time`/`datetime` objects.
"""
from __future__ import annotations

from typing import Optional, Type, TypeVar

from pydantic import BaseModel

from backend.datastore.client import get_db
from backend.models.base import Alert, Case, Customer, Transaction
from backend.models.canonical_entity import CanonicalEntity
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


def _upsert(collection_name: str, key_field: str, model: BaseModel) -> None:
    doc = model.model_dump(mode="json")
    key_value = doc[key_field]
    get_db()[collection_name].replace_one({key_field: key_value}, doc, upsert=True)


def _find_one(collection_name: str, filter_: dict, model_cls: Type[M]) -> Optional[M]:
    doc = get_db()[collection_name].find_one(filter_, {"_id": 0})
    return model_cls.model_validate(doc) if doc else None


def _find_many(collection_name: str, filter_: dict, model_cls: Type[M]) -> list[M]:
    docs = get_db()[collection_name].find(filter_, {"_id": 0})
    return [model_cls.model_validate(d) for d in docs]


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


def upsert_case(case: Case) -> None:
    _upsert("cases", "case_id", case)


def get_case(case_id: str) -> Optional[Case]:
    return _find_one("cases", {"case_id": case_id}, Case)


def list_cases_for_customer(customer_id: str, exclude_case_id: Optional[str] = None) -> list[Case]:
    filter_: dict = {"customer_id": customer_id}
    if exclude_case_id:
        filter_["case_id"] = {"$ne": exclude_case_id}
    return _find_many("cases", filter_, Case)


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
    pattern_ids = [
        doc["pattern_id"] for doc in get_db()["patterns"].find({"case_id": case_id}, {"pattern_id": 1})
    ]
    if pattern_ids:
        get_db()["pattern_transaction_bridge"].delete_many({"pattern_id": {"$in": pattern_ids}})
    get_db()["patterns"].delete_many({"case_id": case_id})


def upsert_pattern_transaction_bridge(bridge: PatternTransactionBridge) -> None:
    _upsert("pattern_transaction_bridge", "bridge_id", bridge)


def list_bridges_for_pattern(pattern_id: str) -> list[PatternTransactionBridge]:
    return _find_many("pattern_transaction_bridge", {"pattern_id": pattern_id}, PatternTransactionBridge)


def upsert_graph_node(node: GraphNode) -> None:
    _upsert("network_graph_nodes", "node_id", node)


def list_graph_nodes_for_case(case_id: str) -> list[GraphNode]:
    return _find_many("network_graph_nodes", {"case_id": case_id}, GraphNode)


def delete_graph_nodes_for_case(case_id: str) -> None:
    get_db()["network_graph_nodes"].delete_many({"case_id": case_id})


def upsert_graph_edge(edge: GraphEdge) -> None:
    _upsert("network_graph_edges", "edge_id", edge)


def list_graph_edges_for_case(case_id: str) -> list[GraphEdge]:
    return _find_many("network_graph_edges", {"case_id": case_id}, GraphEdge)


def delete_graph_edges_for_case(case_id: str) -> None:
    get_db()["network_graph_edges"].delete_many({"case_id": case_id})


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
    get_db()["ai_recommendations"].delete_many({"case_id": case_id})


def upsert_sar_filing(filing: SarFiling) -> None:
    _upsert("sar_filings", "sar_filing_id", filing)


def delete_sar_filing_for_case(case_id: str) -> None:
    """Also used to clean up a stale filing if a re-run's decision is no longer SAR."""
    get_db()["sar_filings"].delete_many({"case_id": case_id})


def get_sar_filing_for_case(case_id: str) -> Optional[SarFiling]:
    return _find_one("sar_filings", {"case_id": case_id}, SarFiling)


def insert_audit_entry(entry: AuditTrailEntry) -> None:
    """Append-only — audit_trail is a log, not an upsert target."""
    get_db()["audit_trail"].insert_one(entry.model_dump(mode="json"))


def list_audit_trail_for_case(case_id: str) -> list[AuditTrailEntry]:
    return _find_many("audit_trail", {"case_id": case_id}, AuditTrailEntry)
