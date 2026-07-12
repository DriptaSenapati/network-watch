"""Scoring models — ScoreBreakdown (embedded), CaseNetworkSummary, AIRecommendation.

CaseNetworkSummary populates `case_network_summary`; AIRecommendation populates
`ai_recommendations`. Every computation emits a full ScoreBreakdown (per-signal
contributions, weights applied, decay factors, floors triggered) so the AI
Recommendation Engine's narrative can cite it directly rather than paraphrase.

Downstream impact: AI Recommendation Engine reads CaseNetworkSummary.composite_score
and .band to decide SAR/EDD/Dismiss; the Copilot and audit_trail read ScoreBreakdown
for explainability. No caller may hardcode a composite score or band threshold —
those come only from scoring_config.yaml via risk_scoring.
"""
from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel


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
    band: str  # SAR / EDD / Dismiss
    overrides_triggered: list[str] = []
    computed_at: datetime


class CaseNetworkSummary(BaseModel):
    case_id: str
    composite_score: float
    band: str
    watchlist_hit_count: int
    circular_flow_flag: bool = False
    structuring_flag: bool = False
    pass_through_flag: bool = False
    mule_fan_in_flag: bool = False
    cross_case_flag: bool = False
    tier1_node_count: int
    tier2_supernode_count: int
    prior_case_link_count: int
    score_breakdown: ScoreBreakdown
    computed_at: datetime


class AIRecommendation(BaseModel):
    recommendation_id: str
    case_id: str
    decision: str  # SAR / EDD / Dismiss
    confidence: float  # 0-1 fraction (see ai_recommendation/recommend.py::compute_confidence,
    # clamped 0.50-0.99) — NOT 0-100. Frontend scales to a percentage at display time
    # (RiskBadge.tsx does confidence * 100); never store a pre-scaled value here.
    narrative: str
    model_used: str
    cites_score_breakdown: bool
    created_at: datetime
