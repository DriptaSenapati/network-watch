/**
 * Domain read shapes used by the app. These mirror the subset of each
 * backend/models/*.py Pydantic model's fields the UI actually renders (see
 * CLAUDE.md's field tables for the full schema) — not a 1:1 duplicate of every
 * column, since most screens only need a handful of fields per row.
 */

export interface CaseRecord {
  case_id: string;
  customer_id: string;
  case_reference: string;
  case_type: string;
  case_subtype: string;
  case_priority: string;
  case_jurisdiction: string;
  case_open_date: string;
  case_due_date: string;
  case_status: string;
  investigator_decision: string | null;
  case_disposition: string | null;
  assigned_investigator_id: string | null;
  assigned_team: string | null;
  dra_trigger_score: number;
  dra_trigger_score_band: string;
  total_alerts: number;
  review_period_start: string;
  review_period_end: string;
  sar_reference_number: string | null;
}

export interface CustomerRecord {
  customer_id: string;
  full_name: string;
  customer_type: string;
  country_of_residence: string;
}

export interface ScoreBreakdown {
  case_id: string;
  config_version: string;
  entity_breakdowns: EntityScoreBreakdown[];
  structure_breakdown: {
    matched_pattern_types: string[];
    matched_pattern_weights: number[];
    max_pattern_weight: number;
    other_pattern_weighted_sum: number;
    dra_corroboration_points: number;
    dra_standalone_points: number;
    structure_score: number;
  };
  subject_entity_score: number;
  max_contribution: number;
  top3_mean_contribution: number;
  structure_score: number;
  weights_applied: Record<string, number>;
  case_bonuses_applied: Record<string, number>;
  composite_score: number;
  band: string;
  overrides_triggered: string[];
  computed_at: string;
}

export interface EntityScoreBreakdown {
  canonical_entity_id: string;
  signals: { signal: string; points: number; detail: string | null }[];
  entity_score: number;
  sanctions_floor_applied: boolean;
  hop: number;
  decay_exempt: boolean;
  decay_factor: number;
  hard_flag_floor_applied: boolean;
  contribution: number;
}

export interface CaseNetworkSummaryRecord {
  case_id: string;
  composite_score: number;
  band: string;
  watchlist_hit_count: number;
  circular_flow_flag: boolean;
  structuring_flag: boolean;
  pass_through_flag: boolean;
  mule_fan_in_flag: boolean;
  cross_case_flag: boolean;
  tier1_node_count: number;
  tier2_supernode_count: number;
  prior_case_link_count: number;
  score_breakdown: ScoreBreakdown;
  computed_at: string;
}

export interface AIRecommendationRecord {
  recommendation_id: string;
  case_id: string;
  decision: "SAR" | "EDD" | "Dismiss";
  confidence: number;
  narrative: string;
  model_used: string;
  cites_score_breakdown: boolean;
  created_at: string;
}

export interface GraphNodeRecord {
  node_id: string;
  case_id: string;
  entity_type: "SUBJECT" | "COUNTERPARTY" | "PRIOR_CASE" | "SUPERNODE";
  canonical_entity_id: string | null;
  prior_case_id: string | null;
  label: string;
  hop: number;
  visibility_tier: number;
  is_supernode: boolean;
  supernode_member_count: number | null;
  supernode_aggregate_amount_usd: number | null;
  risk_score: number | null;
  watchlist_flags: string[];
  pattern_participant: boolean;
}

export interface GraphEdgeRecord {
  edge_id: string;
  case_id: string;
  source_node_id: string;
  target_node_id: string;
  edge_kind: "TRANSACTION" | "KYC_LINK" | "WATCHLIST_LINK" | "PRIOR_CASE_LINK" | "CORRESPONDENT_LEG";
  txn_count: number;
  total_amount_usd: number;
  transaction_ids: string[];
  // Populated instead of transaction_ids for CORRESPONDENT_LEG edges — a
  // correspondent_txn_id is not a transaction_id, never conflated with one.
  correspondent_txn_ids: string[];
}

export interface PatternRecord {
  pattern_id: string;
  case_id: string;
  pattern_type: "CIRCULAR_FLOW" | "STRUCTURING" | "PASS_THROUGH" | "MULE_FAN_IN" | "CROSS_CASE";
  pattern_weight: number;
  participant_canonical_entity_ids: string[];
  participant_node_ids: string[];
  transaction_ids: string[];
  correspondent_txn_ids: string[];
  description: string;
  dra_corroborated: boolean;
  dra_alert_ids: string[];
  dra_score: number | null;
  detected_at: string;
}

export interface TransactionRecord {
  transaction_id: string;
  customer_id: string;
  transaction_date: string;
  cpy_name: string;
  debit_credit_indicator: string;
  transaction_amount: number;
  transaction_currency: string;
  amount_usd: number;
  transaction_channel: string;
  transaction_type: string;
  high_value_flag: boolean;
  round_number_flag: boolean;
  high_risk_country_flag: boolean;
  fatf_blacklist_country_flag: boolean;
  fatf_greylist_country_flag: boolean;
  cash_transaction_flag: boolean;
  threshold_proximity_flag: boolean;
  new_counterparty_flag: boolean;
  belongs_to_pattern: boolean;
  pattern_count: number;
  has_correspondent_leg: boolean;
}

export interface CorrespondentTransactionRecord {
  correspondent_txn_id: string;
  source_transaction_id: string;
  originator_name: string;
  originator_bank_bic: string | null;
  originator_bank_name: string | null;
  originator_bank_country: string | null;
  beneficiary_name: string;
  beneficiary_bank_bic: string | null;
  beneficiary_bank_name: string | null;
  beneficiary_bank_country: string | null;
  transaction_date: string;
  amount_usd: number;
  transaction_currency: string;
  swift_message_type: string | null;
  transaction_narrative: string | null;
  visibility_reason: string | null;
  belongs_to_pattern: boolean;
}

export interface AuditTrailEntryRecord {
  audit_id: string;
  case_id: string;
  node_name: string;
  input_state_keys: string[];
  output_state_keys: string[];
  details: Record<string, unknown>;
  timestamp: string;
}

export interface CanonicalEntityRecord {
  canonical_entity_id: string;
  canonical_name: string;
  entity_type: string;
  is_hsbc_customer: boolean;
}

export interface CounterpartyEnrichmentRecord {
  canonical_entity_id: string;
  sanctions_flag: boolean;
  sanctions_details: string | null;
  pep_flag: boolean;
  pep_tier: number | null;
  adverse_media_flag: boolean;
  adverse_media_severity: string | null;
  internal_watchlist_flag: boolean;
  fatf_country_flag: string | null;
  kyc_status: string | null;
  kyc_gap_flag: boolean;
}

export interface SarFilingRecord {
  sar_filing_id: string;
  case_id: string;
  filing_status: string;
  narrative: string;
  supporting_transaction_ids: string[];
  supporting_canonical_entity_ids: string[];
  jurisdiction: string;
  regulator: string;
  created_at: string;
}

export interface CaseQueueRow {
  case: CaseRecord;
  customer: CustomerRecord;
  summary: { composite_score: number; band: string } | null;
  recommendation: { decision: string } | null;
}
