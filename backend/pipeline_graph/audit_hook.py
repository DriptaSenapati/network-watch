"""Single audit-logging hook wired to every pipeline node. `with_audit` wraps a node
function at graph-construction time (see graph.py) so every node's input/output state
keys are written to `audit_trail` automatically — one central point, impossible to
forget when a new module is added, rather than each module remembering to make its
own audit-write call.

`details` is a real per-node summary (entities screened, patterns found, composite
score, etc.), not an empty placeholder — it's built from the merged state (the
incoming state plus this node's own return value), so a node never has to remember to
report on itself; the hook derives the summary from whatever that node actually
produced.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any, Callable

from backend.datastore import repository
from backend.models.enrichment import AuditTrailEntry
from backend.models.pipeline_state import PipelineState


def _summarize_details(node_name: str, merged: dict) -> dict[str, Any]:
    """Real, human-checkable numbers pulled from whatever this node's own output
    (merged into state) actually contains — never re-derived, never guessed."""
    if node_name == "case_ingestion":
        return {
            "transaction_count": len(merged.get("transactions") or []),
            "correspondent_leg_count": len(merged.get("correspondent_transactions") or []),
        }

    if node_name == "entity_consolidation":
        entities = merged.get("canonical_entities") or []
        return {
            "total_entities_in_registry": len(entities),
            "internal_customer_entities": sum(1 for e in entities if e.is_hsbc_customer),
        }

    if node_name == "counterparty_enrichment":
        enrichment = merged.get("enrichment") or {}
        return {
            "entities_screened": len(enrichment),
            "sanctions_hits": sum(1 for e in enrichment.values() if e.sanctions_flag),
            "pep_hits": sum(1 for e in enrichment.values() if e.pep_flag),
            "adverse_media_hits": sum(1 for e in enrichment.values() if e.adverse_media_flag),
            "internal_watchlist_hits": sum(1 for e in enrichment.values() if e.internal_watchlist_flag),
        }

    if node_name == "pattern_detection":
        patterns = merged.get("patterns") or []
        return {
            "pattern_count": len(patterns),
            "pattern_types": [p.pattern_type for p in patterns],
            "dra_corroborated_count": sum(1 for p in patterns if p.dra_corroborated),
        }

    if node_name == "network_construction":
        nodes = merged.get("graph_nodes") or []
        edges = merged.get("graph_edges") or []
        return {
            "node_count": len(nodes),
            "edge_count": len(edges),
            "supernode_count": sum(1 for n in nodes if n.is_supernode),
            "tier1_node_count": sum(1 for n in nodes if n.visibility_tier == 1),
            "prior_case_link_count": sum(1 for n in nodes if n.entity_type == "PRIOR_CASE"),
        }

    if node_name == "risk_scoring":
        summary = merged.get("network_summary")
        breakdown = merged.get("score_breakdown")
        if summary is None or breakdown is None:
            return {}
        return {
            "composite_score": round(summary.composite_score, 2),
            "band": summary.band,
            "config_version": breakdown.config_version,
            "watchlist_hit_count": summary.watchlist_hit_count,
            "overrides_triggered": breakdown.overrides_triggered,
        }

    if node_name == "ai_recommendation":
        rec = merged.get("recommendation")
        if rec is None:
            return {}
        return {"decision": rec.decision, "confidence": rec.confidence, "model_used": rec.model_used}

    if node_name == "sar_filing":
        # sar_filing_node returns {} (nothing new for PipelineState — the filing is
        # persisted directly, not threaded through state), so this is summarized from
        # what's already in state rather than the node's own return value.
        breakdown = merged.get("score_breakdown")
        return {"filed_for_band": breakdown.band if breakdown else None}

    return {}


def with_audit(node_name: str, node_fn: Callable[[PipelineState], dict]) -> Callable[[PipelineState], dict]:
    def wrapped(state: PipelineState) -> dict:
        input_keys = sorted(k for k, v in state.items() if v not in (None, [], {}))
        result = node_fn(state)
        merged = {**state, **result}
        repository.insert_audit_entry(AuditTrailEntry(
            audit_id=f"AUD-{uuid.uuid4().hex[:12].upper()}",
            case_id=state["case_id"],
            node_name=node_name,
            input_state_keys=input_keys,
            output_state_keys=sorted(result.keys()),
            details=_summarize_details(node_name, merged),
            timestamp=datetime.now(timezone.utc),
        ))
        return result

    wrapped.__name__ = f"audited_{node_name}"
    return wrapped
