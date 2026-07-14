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
  // The source sheet leaves this blank on at least one real case row — nullable
  // to match, not fabricated (see backend/models/base.py::Case.case_subtype).
  case_subtype: string | null;
  case_priority: string;
  case_jurisdiction: string;
  case_open_date: string;
  case_due_date: string;
  case_close_date: string | null;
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

// --- AI Risk Decision Engine output (backend/models/scoring.py) ---

export type RiskLevel = "High" | "Medium" | "Low";

export interface LLMRiskyEntity {
  canonical_entity_id: string | null;
  node_id: string;
  risk_level: RiskLevel;
  rationale: string;
  contributing_signals: string[];
}

export interface LLMRiskyEdge {
  edge_id: string;
  risk_level: RiskLevel;
  rationale: string;
}

export interface CaseNetworkSummaryRecord {
  case_id: string;
  watchlist_hit_count: number;
  circular_flow_flag: boolean;
  structuring_flag: boolean;
  pass_through_flag: boolean;
  mule_fan_in_flag: boolean;
  cross_case_flag: boolean;
  tier1_node_count: number;
  tier2_supernode_count: number;
  prior_case_link_count: number;
  cross_case_link_count: number;
  computed_at: string;
}

export interface AIRecommendationRecord {
  recommendation_id: string;
  case_id: string;
  decision: "SAR" | "EDD" | "Dismiss";
  confidence: number;
  ai_risk_score: number; // 0-100, self-assessed — visualization aid only, never a formula
  overall_risk_level: RiskLevel;
  executive_summary: string;
  key_evidence: string[];
  narrative: string;
  risky_entities: LLMRiskyEntity[];
  risky_edges: LLMRiskyEdge[];
  model_used: string;
  temperature: number; // LLM path's effective temperature (0.0, or 1.0 for GPT-5-family models); -1.0 sentinel for the fallback engine
  overrides_triggered: string[];
  created_at: string;
}

export interface GraphNodeRecord {
  node_id: string;
  case_id: string;
  entity_type: "SUBJECT" | "COUNTERPARTY" | "PRIOR_CASE" | "SUPERNODE";
  canonical_entity_id: string | null;
  prior_case_id: string | null;
  linkage_level: "subject" | "network" | null; // PRIOR_CASE only
  linked_entity_node_id: string | null; // PRIOR_CASE only
  label: string;
  // 0 = subject, 1 = hop-1, 2 = hop-2, 3+ = deep expansion (only present when a
  // hop-2+ node was itself risky, or explicitly expanded, and the trail was chased
  // further — see backend/modules/network_construction/build.py::_expand_deep_network).
  hop: number;
  visibility_tier: number;
  is_supernode: boolean;
  supernode_member_count: number | null;
  supernode_aggregate_amount_usd: number | null;
  risk_score: number | null;
  watchlist_flags: string[];
  pattern_participant: boolean;
  // This node's own compliance hit (sanctions/PEP/internal-watchlist). Gates
  // whether the backend kept expanding past this node into deeper hops.
  is_risky: boolean;
  // True if a risky node sits anywhere further out along this node's own outward
  // edges, at any depth — not just its immediate children. The frontend's default
  // render frontier stops at hop 2; a hop<=2 node with has_deeper_risk=true has an
  // unexplored risky trail beyond it and should blink amber until expanded.
  has_deeper_risk: boolean;
  llm_risk_level: RiskLevel | null;
  llm_rationale: string | null;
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
  first_transaction_date: string | null;
  last_transaction_date: string | null;
  llm_risk_level: RiskLevel | null;
  llm_rationale: string | null;
}

// --- CaseDossier (backend/models/dossier.py) — not its own DB collection; read
// back out of the network_intelligence_assembly audit_trail entry's `details.dossier`
// (see lib/db/dossier.ts), the durable "what exactly was shown to the model" record. ---

export interface DossierTransaction {
  transaction_id: string;
  leg_kind: "TRANSACTION" | "CORRESPONDENT_LEG";
  transaction_date: string;
  amount_usd: number;
  currency: string;
  debit_credit_indicator: string | null;
  counterparty_name: string;
  narrative: string | null;
  swift_message_type: string | null;
  payment_route: string | null;
  high_value_flag: boolean;
  round_number_flag: boolean;
  threshold_proximity_flag: boolean;
  cash_transaction_flag: boolean;
  new_counterparty_flag: boolean;
  unusual_channel_flag: boolean;
  unusual_time_flag: boolean;
  high_risk_country_flag: boolean;
  fatf_greylist_country_flag: boolean;
  fatf_blacklist_country_flag: boolean;
}

export interface DossierEntity {
  canonical_entity_id: string | null;
  node_id: string;
  label: string;
  entity_type: "SUBJECT" | "COUNTERPARTY" | "PRIOR_CASE" | "SUPERNODE";
  party_type: string | null; // INDIVIDUAL / CORPORATE / BANK / UNKNOWN
  hop: number;
  visibility_tier: number;
  is_hsbc_customer: boolean;
  watchlist_flags: string[];
  sanctions_flag: boolean;
  pep_flag: boolean;
  pep_tier: number | null;
  adverse_media_severity: string | null;
  internal_watchlist_flag: boolean;
  fatf_country_flag: string | null;
  kyc_status: string | null;
  kyc_gap_flag: boolean;
  customer_risk_rating: string | null;
  shell_company_flag: boolean | null;
  pattern_participant: boolean;
  is_supernode: boolean;
  supernode_member_count: number | null;
  supernode_aggregate_amount_usd: number | null;
  transactions: DossierTransaction[];
}

export interface DossierEdge {
  edge_id: string;
  source_node_id: string;
  target_node_id: string;
  edge_kind: string;
  txn_count: number;
  total_amount_usd: number;
  first_transaction_date: string | null;
  last_transaction_date: string | null;
}

export interface DossierPriorCaseLink {
  case_id: string;
  case_reference: string;
  linkage_level: "subject" | "network";
  shared_entity_label: string | null;
  linked_node_id: string | null;
  // Open prior cases have no final disposition — investigator_decision is only a
  // real signal when case_status is "Closed"; an absent decision on an Open case
  // means "not decided yet", not "clean".
  case_status: string;
  investigator_decision: string | null;
  months_old: number;
}

export interface DossierPattern {
  pattern_id: string;
  pattern_type: string;
  pattern_weight: number;
  description: string;
  dra_corroborated: boolean;
  participants: DossierEntity[];
  transactions: DossierTransaction[];
}

export interface CaseDossier {
  case_id: string;
  subject_label: string;
  dra_trigger_score: number;
  dra_trigger_score_band: string;
  dra_primary_driver: string | null;
  total_alerts: number;
  alert_narratives: string[];
  entities: DossierEntity[];
  edges: DossierEdge[];
  patterns: DossierPattern[];
  prior_case_links: DossierPriorCaseLink[];
  watchlist_hit_count: number;
  tier1_node_count: number;
  tier2_supernode_count: number;
}

export interface PatternRecord {
  pattern_id: string;
  case_id: string;
  // Widened to string (not just the five rule-based types) — the AI Risk Decision
  // Engine can materialize a pattern under a novel label via suggested_patterns.
  pattern_type: string;
  pattern_weight: number;
  participant_canonical_entity_ids: string[];
  participant_node_ids: string[];
  transaction_ids: string[];
  correspondent_txn_ids: string[];
  description: string;
  dra_corroborated: boolean;
  dra_alert_ids: string[];
  dra_score: number | null;
  // "RULE" = one of the deterministic detectors in pattern_detection. "AI" = the AI
  // Risk Decision Engine spotted it narratively from the dossier and it was
  // materialized into a real pattern row — see PatternRecord's backend docstring.
  detected_by: "RULE" | "AI";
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
  entity_type: string; // INDIVIDUAL / CORPORATE / BANK / UNKNOWN / INTERNAL_CUSTOMER
  is_hsbc_customer: boolean;
  hsbc_customer_id: string | null;
  raw_name_variants: string[];
  known_bank_bics: string[];
  known_account_countries: string[];
  known_account_number_last4s: string[];
  match_confidence: number;
  first_seen_date: string | null;
  last_seen_date: string | null;
}

// --- Entity Consolidation tab — read from the entity_consolidation audit_trail
// entry's `details` (see backend/pipeline_graph/audit_hook.py), not its own DB
// collection. variant_matches carries the real recomputed Fellegi-Sunter name-match
// weight for every entity that merged 2+ raw mentions — actual algorithm output for
// this case's real data, not an illustrative number. ---

export interface VariantMatchExplanation {
  variant_a: string;
  normalized_a: string;
  variant_b: string;
  normalized_b: string;
  similarity_ratio: number;
  name_field_agrees: boolean;
  name_agreement_weight: number;
}

export interface EntityVariantMatches {
  canonical_entity_id: string;
  canonical_label: string;
  matches: VariantMatchExplanation[];
}

export interface FSFieldReference {
  field: string;
  m_probability: number;
  u_probability: number;
  agreement_weight: number;
  disagreement_weight: number;
}

export interface EntityConsolidationDetails {
  total_entities_in_registry: number;
  internal_customer_entities: number;
  case_entity_count: number;
  case_internal_entity_count: number;
  case_external_entity_count: number;
  case_raw_mention_count: number;
  consolidated_entity_count: number;
  entities: CanonicalEntityRecord[];
  variant_matches: EntityVariantMatches[];
  // Algorithm reference, live-computed from consolidate.py's actual constants —
  // never hand-copied into the frontend.
  field_reference: FSFieldReference[];
  name_similarity_match_ratio: number;
  match_weight_threshold: number;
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
  summary: { watchlist_hit_count: number; cross_case_link_count: number } | null;
  recommendation: { decision: string; ai_risk_score: number } | null;
}
