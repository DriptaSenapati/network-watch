"""Risk-decision models. `CaseNetworkSummary` populates `case_network_summary`
(deterministic structural facts only — no score, no band, no opinion);
`AIRecommendation` populates `ai_recommendations` and is the actual SAR/EDD/Dismiss
decision, produced by the AI Risk Decision Engine (LLM, temperature 0, or the
deterministic fallback engine when no LLM is available — see
`backend/modules/ai_risk_assessment/assess.py`). `AIRecommendation` doubles as the
LLM's structured-output response schema, which is why its categorical fields use
`Literal` rather than this codebase's usual plain-`str`-with-comment convention —
it constrains the model's JSON output, not just documents intent.

The old formula-derived `ScoreBreakdown`/`EntityScoreBreakdown`/
`StructureScoreBreakdown` classes are kept here for the fallback engine's internal
use only (`backend/modules/risk_scoring/score.py`) — never persisted, never part of
`PipelineState`. Nothing downstream needs to know which engine produced an
`AIRecommendation` except via its `model_used` field; both engines emit the exact
same shape.

Downstream impact: `network_annotation` reads `risky_entities`/`risky_edges` to
loop the decision back onto the persisted graph; the Copilot and audit_trail read
`AIRecommendation` for explainability; SAR filing is built from it + the dossier
directly. No caller may hardcode a decision — it comes only from this engine.
"""
from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel

RiskLevel = Literal["High", "Medium", "Low"]
Decision = Literal["SAR", "EDD", "Dismiss"]


# --- Fallback engine's internal working data (formula-derived, never persisted) ---


class EntitySignalContribution(BaseModel):
    signal: str
    points: float
    detail: str | None = None


class EntityScoreBreakdown(BaseModel):
    canonical_entity_id: str
    signals: list[EntitySignalContribution]
    entity_score: float  # min(100, sum of signal contributions), sanctions sets floor 90
    sanctions_floor_applied: bool = False
    hop: int
    decay_exempt: bool  # sanctions at hop<=1, or pattern participant
    decay_factor: float  # 0.6 ** hop, or 1.0 if decay_exempt
    hard_flag_floor_applied: bool = False
    contribution: float  # network-adjusted contribution feeding max/top3-mean


class StructureScoreBreakdown(BaseModel):
    matched_pattern_types: list[str]
    matched_pattern_weights: list[float]
    max_pattern_weight: float
    other_pattern_weighted_sum: float  # 0.5 * sum(other pattern weights)
    dra_corroboration_points: float
    dra_standalone_points: float  # dra_score * dra_standalone_factor
    structure_score: float  # capped at 100


class ScoreBreakdown(BaseModel):
    """Fallback engine's internal working data only — see module docstring."""

    case_id: str
    config_version: str
    entity_breakdowns: list[EntityScoreBreakdown]
    structure_breakdown: StructureScoreBreakdown
    subject_entity_score: float
    max_contribution: float
    top3_mean_contribution: float
    structure_score: float
    weights_applied: dict[str, float]  # w1_subject..w4_structure
    case_bonuses_applied: dict[str, float]
    composite_score: float
    band: Decision
    overrides_triggered: list[str] = []
    computed_at: datetime


# --- Persisted collections ---


class CaseNetworkSummary(BaseModel):
    """Populates `case_network_summary` — objective structural facts computed once
    by network_intelligence_assembly, regardless of which decision engine runs
    afterward. No score, no band: the decision lives solely on AIRecommendation."""

    case_id: str
    watchlist_hit_count: int
    circular_flow_flag: bool = False
    structuring_flag: bool = False
    pass_through_flag: bool = False
    mule_fan_in_flag: bool = False
    cross_case_flag: bool = False
    tier1_node_count: int
    tier2_supernode_count: int
    prior_case_link_count: int
    cross_case_link_count: int = 0
    computed_at: datetime


class LLMRiskyEntity(BaseModel):
    canonical_entity_id: str | None = None
    node_id: str
    risk_level: RiskLevel
    rationale: str
    contributing_signals: list[str] = []


class LLMRiskyEdge(BaseModel):
    edge_id: str
    risk_level: RiskLevel
    rationale: str


class LLMSuggestedPattern(BaseModel):
    """A structural multi-transaction pattern the engine spotted narratively from
    the dossier's raw per-entity transaction detail and edge transfer windows, that
    is NOT already present in the dossier's `patterns` array (i.e. the deterministic
    detectors in modules/pattern_detection/detect.py missed it). Materialized into a
    real PatternRecord — tagged detected_by="AI" — by
    ai_risk_assessment/assess.py::materialize_suggested_patterns, so it still
    surfaces on the Patterns tab rather than being visible only in the narrative."""

    # The four known categories match the rule-based detectors; "NOVEL" is the
    # explicit escape hatch for a genuine multi-transaction scheme that fits none
    # of them — the model must then name it via `novel_pattern_label`. Kept as a
    # Literal (not an open str) so the model either picks a known type or
    # consciously declares novelty — it can never free-type the category field.
    # CROSS_CASE is deliberately excluded: it's a registry-lookup proxy, not a
    # narratively-spotted structural pattern.
    pattern_type: Literal["CIRCULAR_FLOW", "STRUCTURING", "PASS_THROUGH", "MULE_FAN_IN", "NOVEL"]
    # Only meaningful when pattern_type == "NOVEL": a short descriptive
    # UPPER_SNAKE_CASE name the model coins for the scheme (e.g.
    # RAPID_FUNNEL_OUT). Sanitized into the persisted PatternRecord.pattern_type
    # by materialize_suggested_patterns; ignored for the four known types.
    novel_pattern_label: str | None = None
    description: str
    node_ids: list[str]  # participating entities' node_id, from the dossier
    transaction_ids: list[str] = []  # underlying transaction/correspondent-leg ids, if identifiable
    dra_corroborated: bool = False


class LLMRiskDecision(BaseModel):
    """The LLM's structured-output response schema — deliberately narrower than
    AIRecommendation. Only what the model itself decides; recommendation_id,
    case_id, model_used, temperature, created_at, and narrative are assigned by
    `run_llm_assessment` after the call, not asked of the model."""

    decision: Decision
    confidence: float
    ai_risk_score: int
    overall_risk_level: RiskLevel
    executive_summary: str
    key_evidence: list[str]
    risky_entities: list[LLMRiskyEntity]
    risky_edges: list[LLMRiskyEdge]
    suggested_patterns: list[LLMSuggestedPattern] = []


class AIRecommendation(BaseModel):
    """Populates `ai_recommendations` — the SAR/EDD/Dismiss decision itself, plus
    which specific entities/connections the engine judged risky and why. Produced
    by `backend/modules/ai_risk_assessment/assess.py`."""

    recommendation_id: str
    case_id: str
    decision: Decision
    confidence: float  # 0-1 fraction, clamped 0.50-0.99 — NOT 0-100. Frontend scales
    # to a percentage at display time (RiskBadge.tsx does confidence * 100); never
    # store a pre-scaled value here.
    ai_risk_score: int  # 0-100, self-assessed — a visualization aid only, not a
    # formula-derived composite. Never used for decision logic; the categorical
    # `decision`/`overall_risk_level` fields are the engine's actual judgment.
    overall_risk_level: RiskLevel
    executive_summary: str
    key_evidence: list[str]
    narrative: str  # prose, built from executive_summary + key_evidence — kept for
    # SAR-filing text and any display expecting a single paragraph.
    risky_entities: list[LLMRiskyEntity]
    risky_edges: list[LLMRiskyEdge]
    suggested_patterns: list[LLMSuggestedPattern] = []
    model_used: str
    temperature: float  # the LLM path's effective temperature (0.0, or 1.0 for
    # GPT-5-family models that reject an explicit temperature — see
    # llm/client.py::effective_temperature); -1.0 for the deterministic fallback
    # engine (no temperature concept applies, but the field must be unambiguous
    # about "not the LLM path").
    overrides_triggered: list[str] = []
    created_at: datetime
