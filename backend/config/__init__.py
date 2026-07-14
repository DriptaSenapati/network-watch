"""Loader for scoring_config.yaml — the single source of truth for every scoring
weight, floor, decay factor, and band. No module outside this file should
hardcode a number from the Scoring Engine spec; import load_scoring_config()
and read values off the returned model instead.
"""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path

import yaml
from pydantic import BaseModel

_CONFIG_PATH = Path(__file__).resolve().parent / "scoring_config.yaml"


class Weights(BaseModel):
    w1_subject: float
    w2_max_contribution: float
    w3_top3_mean: float
    w4_structure: float


class AdverseMediaWeights(BaseModel):
    low: float
    medium: float
    high: float


class DispositionWeights(BaseModel):
    SAR_FILED: float
    ESCALATED: float
    DISMISSED: float


class EntitySignals(BaseModel):
    sanctions_floor: float
    pep_tier1: float
    pep_tier2: float
    internal_watchlist: float
    adverse_media: AdverseMediaWeights
    prior_case_base: float
    disposition_weights: DispositionWeights
    fatf_grey: float
    fatf_black: float
    kyc_gap: float
    cash_intensity_anomaly: float
    unexplained_volume: float
    pattern_participant: float


class PatternWeights(BaseModel):
    CIRCULAR_FLOW: float
    STRUCTURING: float
    PASS_THROUGH: float
    MULE_FAN_IN: float
    CROSS_CASE: float


class Structure(BaseModel):
    pattern_weights: PatternWeights
    dra_corroboration_factor: float
    dra_standalone_factor: float
    cap: float


class CaseBonuses(BaseModel):
    sanctions_hop_le_1: float
    pep_tier1_hop_le_1: float


class Bands(BaseModel):
    sar_min: float
    edd_min: float


class ScoringConfig(BaseModel):
    config_version: str
    weights: Weights
    hop_decay_base: float
    hard_flag_floor: float
    decay_exempt: list[str]
    entity_signals: EntitySignals
    structure: Structure
    case_bonuses: CaseBonuses
    bands: Bands
    overrides: list[str]
    prior_case_lookback_months: int
    history_lookback_months: int
    hop2_expansion_threshold: float
    supernode_min_txn_count: int
    max_deep_hop_depth: int
    max_deep_expansion_nodes: int
    circular_flow_max_cycle_len: int
    circular_flow_max_span_days: int
    pattern_participant_extra_lookback_months: int


@lru_cache(maxsize=1)
def load_scoring_config() -> ScoringConfig:
    with open(_CONFIG_PATH, "r", encoding="utf-8") as f:
        raw = yaml.safe_load(f)
    return ScoringConfig.model_validate(raw)
