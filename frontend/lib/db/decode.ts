/**
 * SQLite has no native boolean or array/object column type. The Python side
 * (backend/datastore/client.py) encodes bool Pydantic fields as INTEGER 0/1 and
 * list/dict/nested-model fields as JSON text (see `container_fields()` there). Prisma's
 * SQLite introspection sees both as plain Int/String columns, so this module is the
 * frontend-side mirror of that same field classification, kept in sync by hand.
 *
 * If a backend model gains/loses a bool or container field, update the matching list
 * below (and re-run `npm run db:sync`).
 */

const BOOLEAN_FIELDS = {
  customers: [
    "pep_flag", "sanctions_flag", "adverse_media_flag", "internal_watchlist_flag",
    "address_mismatch_flag", "ownership_transparency_flag", "shell_company_flag",
    "shell_reason_no_employees", "shell_reason_virtual_office",
    "shell_reason_no_verifiable_revenue", "shell_reason_newly_incorporated",
    "shell_reason_secrecy_jurisdiction", "shell_reason_no_online_presence",
    "regulated_entity_flag", "regulatory_sanction_flag",
  ],
  transactions: [
    "cpy_is_hsbc_customer", "high_value_flag", "round_number_flag",
    "high_risk_country_flag", "fatf_blacklist_country_flag", "fatf_greylist_country_flag",
    "new_counterparty_flag", "unusual_channel_flag", "unusual_time_flag",
    "cash_transaction_flag", "threshold_proximity_flag", "rejected_flag",
    "belongs_to_pattern", "has_correspondent_leg",
  ],
  correspondent_transactions: ["belongs_to_pattern"],
  cases: ["sla_breached_flag", "escalated_flag"],
  alerts: [],
  canonical_entities: ["is_hsbc_customer"],
  counterparty_enrichment: [
    "is_hsbc_customer", "sanctions_flag", "pep_flag", "adverse_media_flag",
    "internal_watchlist_flag", "kyc_gap_flag",
  ],
  patterns: ["dra_corroborated"],
  pattern_transaction_bridge: [],
  network_graph_nodes: ["is_supernode", "pattern_participant", "is_risky", "has_deeper_risk"],
  network_graph_edges: [],
  case_network_summary: [
    "circular_flow_flag", "structuring_flag", "pass_through_flag",
    "mule_fan_in_flag", "cross_case_flag",
  ],
  ai_recommendations: [],
  sar_filings: [],
  audit_trail: [],
} as const;

const CONTAINER_FIELDS = {
  customers: [],
  transactions: [],
  correspondent_transactions: [],
  cases: [],
  alerts: [],
  canonical_entities: [
    "raw_name_variants", "known_bank_bics", "known_account_countries",
    "known_account_number_last4s",
  ],
  counterparty_enrichment: [],
  patterns: [
    "participant_canonical_entity_ids", "participant_node_ids", "transaction_ids",
    "correspondent_txn_ids", "dra_alert_ids",
  ],
  pattern_transaction_bridge: [],
  network_graph_nodes: ["watchlist_flags"],
  network_graph_edges: ["transaction_ids", "correspondent_txn_ids"],
  case_network_summary: [],
  ai_recommendations: ["key_evidence", "risky_entities", "risky_edges", "overrides_triggered"],
  sar_filings: ["supporting_transaction_ids", "supporting_canonical_entity_ids"],
  audit_trail: ["input_state_keys", "output_state_keys", "details"],
} as const;

export type CollectionName = keyof typeof BOOLEAN_FIELDS;

/**
 * Coerces INTEGER 0/1 -> boolean and JSON-TEXT -> parsed value for the fields known
 * to need it on `collection`, and returns the rest of the row untouched. Safe to call
 * on any plain object returned by a Prisma `findMany`/`findUnique`.
 */
export function decodeRow<T extends Record<string, unknown>>(
  collection: CollectionName,
  row: T
): Record<string, unknown> {
  const decoded: Record<string, unknown> = { ...row };
  for (const field of BOOLEAN_FIELDS[collection]) {
    if (decoded[field] !== null && decoded[field] !== undefined) {
      decoded[field] = Boolean(decoded[field]);
    }
  }
  for (const field of CONTAINER_FIELDS[collection]) {
    const value = decoded[field];
    if (typeof value === "string") {
      decoded[field] = JSON.parse(value);
    }
  }
  return decoded;
}

export function decodeRows<T extends Record<string, unknown>>(
  collection: CollectionName,
  rows: T[]
): Record<string, unknown>[] {
  return rows.map((row) => decodeRow(collection, row));
}
