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

import difflib
import uuid
from datetime import datetime, timezone
from typing import Any, Callable

from backend.datastore import repository
from backend.models.enrichment import AuditTrailEntry
from backend.models.pipeline_state import PipelineState
from backend.modules.entity_consolidation.consolidate import (
    _FS_FIELDS,
    _FS_MATCH_WEIGHT_THRESHOLD,
    _NAME_SIMILARITY_MATCH_RATIO,
    _field_weight,
    build_correspondent_party_entity_map,
    build_txn_to_entity_map,
    normalize_name,
)

# Live-computed from the actual algorithm constants in consolidate.py — never
# hand-copied into the frontend, so the Entity Consolidation tab's "how this works"
# explainer can never drift out of sync with the real matching logic.
_FS_FIELD_REFERENCE = [
    {
        "field": field,
        "m_probability": m,
        "u_probability": u,
        "agreement_weight": round(_field_weight(True, m, u), 2),
        "disagreement_weight": round(_field_weight(False, m, u), 2),
    }
    for field, (m, u) in _FS_FIELDS.items()
]


def _variant_match_explanation(canonical_variant: str, other_variant: str) -> dict[str, Any]:
    """Recomputes the real Fellegi-Sunter *name* agreement weight between two raw
    mentions that resolved to the same entity — the actual algorithm re-run against
    this case's real data, not an illustrative/fabricated number. Only the name
    field is reconstructable after the fact (bank BIC/account country/account
    number are aggregated onto the entity, not kept per-mention, so a full
    multi-field score can't be replayed) — but name is by far the dominant signal
    (m/u = 0.95/0.01 vs ~0.5-0.6/0.4-0.45 for the others), so it's the
    representative figure for "why did this match."
    """
    m, u = _FS_FIELDS["name"]
    norm_a = normalize_name(canonical_variant)
    norm_b = normalize_name(other_variant)
    ratio = difflib.SequenceMatcher(None, norm_a, norm_b).ratio()
    agrees = ratio >= _NAME_SIMILARITY_MATCH_RATIO
    return {
        "variant_a": canonical_variant,
        "normalized_a": norm_a,
        "variant_b": other_variant,
        "normalized_b": norm_b,
        "similarity_ratio": round(ratio, 3),
        "name_field_agrees": agrees,
        "name_agreement_weight": round(_field_weight(agrees, m, u), 2),
    }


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
        transactions = merged.get("transactions") or []
        correspondent_legs = merged.get("correspondent_transactions") or []

        # `canonical_entities` in state is the full persisted registry (existing +
        # touched) — narrow to just the entities *this case's own* mentions
        # resolved to, the same way every downstream node reconstructs its
        # case-scoped view (see build_txn_to_entity_map's own docstring).
        txn_to_entity = build_txn_to_entity_map(transactions, entities)
        correspondent_party_to_entity = build_correspondent_party_entity_map(correspondent_legs, entities)
        case_entity_ids = set(txn_to_entity.values()) | set(correspondent_party_to_entity.values())
        entities_by_id = {e.canonical_entity_id: e for e in entities}
        case_entities = [entities_by_id[eid] for eid in case_entity_ids if eid in entities_by_id]
        consolidated = [e for e in case_entities if len(e.raw_name_variants) > 1]

        variant_matches = [
            {
                "canonical_entity_id": e.canonical_entity_id,
                "canonical_label": e.canonical_name,
                "matches": [
                    _variant_match_explanation(e.raw_name_variants[0], variant)
                    for variant in e.raw_name_variants[1:]
                ],
            }
            for e in consolidated
        ]

        return {
            "total_entities_in_registry": len(entities),
            "internal_customer_entities": sum(1 for e in entities if e.is_hsbc_customer),
            "case_entity_count": len(case_entities),
            "case_internal_entity_count": sum(1 for e in case_entities if e.is_hsbc_customer),
            "case_external_entity_count": sum(1 for e in case_entities if not e.is_hsbc_customer),
            "case_raw_mention_count": len(transactions) + 2 * len(correspondent_legs),
            "consolidated_entity_count": len(consolidated),
            # Full per-entity detail + real recomputed match math included
            # deliberately — this is the durable "what consolidation actually did
            # for this case, and why" record the Entity Consolidation tab reads.
            "entities": [e.model_dump(mode="json") for e in case_entities],
            "variant_matches": variant_matches,
            # Algorithm reference, live-computed — the Entity Consolidation tab's
            # "how this works" explainer, never a hand-copied constant.
            "field_reference": _FS_FIELD_REFERENCE,
            "name_similarity_match_ratio": _NAME_SIMILARITY_MATCH_RATIO,
            "match_weight_threshold": _FS_MATCH_WEIGHT_THRESHOLD,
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
        prior_case_nodes = [n for n in nodes if n.entity_type == "PRIOR_CASE"]
        return {
            "node_count": len(nodes),
            "edge_count": len(edges),
            "supernode_count": sum(1 for n in nodes if n.is_supernode),
            "tier1_node_count": sum(1 for n in nodes if n.visibility_tier == 1),
            "prior_case_link_count": len(prior_case_nodes),
            "cross_case_link_count": sum(1 for n in prior_case_nodes if n.linkage_level == "network"),
        }

    if node_name == "network_intelligence_assembly":
        dossier = merged.get("case_dossier")
        summary = merged.get("network_summary")
        if dossier is None or summary is None:
            return {}
        # Full dossier JSON included deliberately — this is the durable "what
        # exactly was shown to the AI Risk Decision Engine" audit record.
        return {
            "entity_count": len(dossier.entities),
            "edge_count": len(dossier.edges),
            "pattern_count": len(dossier.patterns),
            "prior_case_link_count": len(dossier.prior_case_links),
            "cross_case_link_count": summary.cross_case_link_count,
            "watchlist_hit_count": summary.watchlist_hit_count,
            "dossier": dossier.model_dump(mode="json"),
        }

    if node_name == "ai_risk_assessment":
        rec = merged.get("recommendation")
        if rec is None:
            return {}
        # Full evidence/risky-entity/risky-edge arrays included deliberately — this
        # is the durable "what the engine decided and why" audit record.
        return {
            "decision": rec.decision,
            "confidence": rec.confidence,
            "ai_risk_score": rec.ai_risk_score,
            "overall_risk_level": rec.overall_risk_level,
            "model_used": rec.model_used,
            "temperature": rec.temperature,
            "overrides_triggered": rec.overrides_triggered,
            "key_evidence": rec.key_evidence,
            "risky_entities": [e.model_dump(mode="json") for e in rec.risky_entities],
            "risky_edges": [e.model_dump(mode="json") for e in rec.risky_edges],
            "suggested_patterns": [p.model_dump(mode="json") for p in rec.suggested_patterns],
        }

    if node_name == "network_annotation":
        nodes = merged.get("graph_nodes") or []
        edges = merged.get("graph_edges") or []
        patterns = merged.get("patterns") or []
        return {
            "nodes_annotated": sum(1 for n in nodes if n.llm_risk_level),
            "edges_annotated": sum(1 for e in edges if e.llm_risk_level),
            "ai_patterns_persisted": sum(1 for p in patterns if p.detected_by == "AI"),
        }

    if node_name == "sar_filing":
        # sar_filing_node returns {} (nothing new for PipelineState — the filing is
        # persisted directly, not threaded through state), so this is summarized from
        # what's already in state rather than the node's own return value.
        rec = merged.get("recommendation")
        return {"filed_for_decision": rec.decision if rec else None}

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
