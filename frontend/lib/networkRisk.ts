/**
 * Pure, deterministic risk-labeling and narrative helpers for the Network Graph
 * screen. No DB/LLM calls here on purpose: every node/edge click needs an instant
 * answer, and the underlying signals (llm_risk_level/llm_rationale from the AI Risk
 * Decision Engine's loop-back, watchlist flags, pattern membership) are already
 * fully computed and persisted directly on the node/edge by Network Construction
 * and Network Annotation — this module only turns those into a level label and a
 * plain-language sentence, it never invents a new score.
 */
import type {
  GraphNodeRecord,
  GraphEdgeRecord,
  PatternRecord,
  TransactionRecord,
  CorrespondentTransactionRecord,
} from "@/lib/db/types";

export type RiskLevel = "Low" | "Medium" | "High" | "Critical";
export type RiskTone = "dismiss" | "edd" | "sar" | "sanctions";

export const RISK_LEVEL_TONE: Record<RiskLevel, RiskTone> = {
  Low: "dismiss",
  Medium: "edd",
  High: "sar",
  Critical: "sanctions",
};

/** Sanctions hits are always Critical regardless of what the AI engine flagged
 * (or didn't); otherwise the AI Risk Decision Engine's own llm_risk_level is the
 * primary signal (it reasoned over the full case, this module hasn't); a node the
 * engine didn't flag but that carries a watchlist hit or pattern membership is
 * still at least worth a second look (Medium); anything else is Low. */
export function riskLevelForNode(node: GraphNodeRecord): RiskLevel {
  if (node.watchlist_flags.includes("SANCTIONS")) return "Critical";
  if (node.llm_risk_level === "High") return "High";
  if (node.llm_risk_level === "Medium") return "Medium";
  if (node.llm_risk_level === "Low") return "Low";
  if (node.watchlist_flags.length > 0 || node.pattern_participant) return "Medium";
  return "Low";
}

export function buildNodeNarrative(node: GraphNodeRecord, patternLabels: string[]): string {
  const patternPhrase = patternLabels.length
    ? ` Also a named participant in the ${patternLabels.join(" / ")} pattern.`
    : "";
  if (node.entity_type === "PRIOR_CASE") {
    const linkagePhrase = node.linkage_level === "network"
      ? "linked via a shared counterparty entity across cases (cross-case linkage)"
      : "a prior case on file for this customer";
    const aiPhrase = node.llm_risk_level ? ` Flagged ${node.llm_risk_level} risk by the AI decision engine: ${node.llm_rationale}` : "";
    return `${node.label} — ${linkagePhrase}.${aiPhrase}`;
  }
  if (node.is_supernode) {
    const amount = node.supernode_aggregate_amount_usd ?? 0;
    return `${node.supernode_member_count ?? 0} routine transactions totaling $${amount.toLocaleString()} across counterparties with no watchlist, pattern, or anomaly signals — collapsed into one node to reduce clutter, not because the total is small.`;
  }
  const level = riskLevelForNode(node);
  if (node.llm_rationale) {
    return `${node.label} — flagged ${level} risk by the AI decision engine: ${node.llm_rationale}${patternPhrase}`;
  }
  if (node.watchlist_flags.length > 0) {
    return `${node.label} carries a ${node.watchlist_flags.join(", ")} hit.${patternPhrase}`;
  }
  if (patternLabels.length) {
    return `${node.label} is a named participant in the ${patternLabels.join(" / ")} pattern.`;
  }
  return `${node.label} shows no watchlist hits, pattern involvement, or AI-flagged risk signals in the review window.`;
}

/** The persisted edge whose owning HSBC customer the transaction's debit/credit
 * indicator is relative to: the subject for every hop0-anchored edge, but the
 * hop-2 ("other customer") node for a hop1->hop2 edge — see
 * network_construction/build.py's hop-2 expansion, which sources those rows via
 * list_transactions_by_counterparty_name against the hop-1 entity, so the
 * transaction's own customer_id is the hop-2 node, not the hop-1 one. */
export function edgeOwnerNodeId(edge: GraphEdgeRecord, nodeById: Map<string, GraphNodeRecord>): string {
  const source = nodeById.get(edge.source_node_id);
  const target = nodeById.get(edge.target_node_id);
  if (!source || !target) return edge.source_node_id;
  if (source.hop === 1 && target.hop === 2) return target.node_id;
  return edge.source_node_id;
}

/** BFS over TRANSACTION-kind links (prior-case links excluded — those aren't money
 * flow) to find the chain of edges connecting the subject to any node, so the side
 * panel can show direct vs. indirect transactions rather than just the last leg.
 * Works for any graph shape/size — not assuming the star topology of the two demo
 * cases. */
export function findPathEdges(subjectId: string, targetId: string, edges: GraphEdgeRecord[]): GraphEdgeRecord[] {
  if (subjectId === targetId) return [];
  const adjacency = new Map<string, GraphEdgeRecord[]>();
  for (const e of edges) {
    if (e.edge_kind === "PRIOR_CASE_LINK") continue;
    if (!adjacency.has(e.source_node_id)) adjacency.set(e.source_node_id, []);
    if (!adjacency.has(e.target_node_id)) adjacency.set(e.target_node_id, []);
    adjacency.get(e.source_node_id)!.push(e);
    adjacency.get(e.target_node_id)!.push(e);
  }
  const visited = new Set([subjectId]);
  const queue: { nodeId: string; path: GraphEdgeRecord[] }[] = [{ nodeId: subjectId, path: [] }];
  while (queue.length) {
    const { nodeId, path } = queue.shift()!;
    if (nodeId === targetId) return path;
    for (const e of adjacency.get(nodeId) ?? []) {
      const next = e.source_node_id === nodeId ? e.target_node_id : e.source_node_id;
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push({ nodeId: next, path: [...path, e] });
    }
  }
  return [];
}

export interface EdgeStats {
  txns: TransactionRecord[];
  txnCount: number;
  totalUsd: number;
  debitCount: number;
  debitUsd: number;
  creditCount: number;
  creditUsd: number;
  dateRange: [string, string] | null;
  ownerLabel: string;
  counterpartyLabel: string;
}

export function computeEdgeStats(
  edge: GraphEdgeRecord,
  txns: TransactionRecord[],
  ownerLabel: string,
  counterpartyLabel: string
): EdgeStats {
  let debitCount = 0;
  let debitUsd = 0;
  let creditCount = 0;
  let creditUsd = 0;
  let totalUsd = 0;
  const dates = txns.map((t) => t.transaction_date).sort();
  for (const t of txns) {
    totalUsd += t.amount_usd;
    if (t.debit_credit_indicator === "D") {
      debitCount += 1;
      debitUsd += t.amount_usd;
    } else if (t.debit_credit_indicator === "C") {
      creditCount += 1;
      creditUsd += t.amount_usd;
    }
  }
  return {
    txns,
    txnCount: txns.length,
    totalUsd,
    debitCount,
    debitUsd,
    creditCount,
    creditUsd,
    dateRange: dates.length ? [dates[0], dates[dates.length - 1]] : null,
    ownerLabel,
    counterpartyLabel,
  };
}

const WARNING_FLAG_LABELS: Array<[keyof TransactionRecord, string]> = [
  ["high_risk_country_flag", "High-Risk Country"],
  ["fatf_greylist_country_flag", "FATF Greylist"],
  ["cash_transaction_flag", "Cash"],
  ["threshold_proximity_flag", "Threshold Proximity"],
  ["round_number_flag", "Round Number"],
  ["new_counterparty_flag", "New Counterparty"],
];

export function riskFlagsForTxn(t: TransactionRecord): string[] {
  const flags: string[] = [];
  if (t.fatf_blacklist_country_flag) flags.push("FATF Blacklist");
  for (const [field, label] of WARNING_FLAG_LABELS) {
    if (t[field]) flags.push(label);
  }
  if (t.belongs_to_pattern) flags.push("Pattern");
  return flags;
}

export interface EdgeRiskInfo {
  level: RiskLevel;
  /** Literal hex, not a CSS var() — this feeds Cytoscape's canvas renderer, which
   * (unlike DOM/CSSOM) does not resolve custom properties. */
  color: string;
  reasons: string[];
  patternIds: string[];
}

/** AI-flagged edges (network_annotation's loop-back) get their own distinct color —
 * additive on top of, and rendered before, the pattern/blacklist/warning checks
 * below, so an edge the engine specifically called out never gets silently
 * downgraded by this client-side heuristic. */
export function computeEdgeRisk(
  edge: GraphEdgeRecord,
  stats: EdgeStats,
  patterns: PatternRecord[],
  patternColorFor: (patternType: string) => string
): EdgeRiskInfo {
  if (edge.llm_risk_level === "High") {
    return { level: "Critical", color: "#7A2E90", reasons: [edge.llm_rationale ?? "Flagged High risk by the AI decision engine."], patternIds: [] };
  }
  if (edge.edge_kind === "PRIOR_CASE_LINK") {
    const reason = edge.llm_rationale ?? "Prior-case linkage — contributes case history context, not a transaction flow.";
    return { level: edge.llm_risk_level ? "Medium" : "Low", color: "#B8720A", reasons: [reason], patternIds: [] };
  }
  const matchedPatterns = patterns.filter((p) => p.transaction_ids.some((id) => edge.transaction_ids.includes(id)));
  const blacklisted = stats.txns.filter((t) => t.fatf_blacklist_country_flag);
  const warningTxns = stats.txns.filter((t) => riskFlagsForTxn(t).length > 0 && !t.fatf_blacklist_country_flag && !matchedPatterns.length);

  if (matchedPatterns.length > 0) {
    const first = matchedPatterns[0];
    return {
      level: "Critical",
      color: patternColorFor(first.pattern_type),
      reasons: matchedPatterns.map((p) => `${p.transaction_ids.filter((id) => edge.transaction_ids.includes(id)).length} transaction(s) matched the ${p.pattern_type.replace(/_/g, " ")} pattern`),
      patternIds: matchedPatterns.map((p) => p.pattern_id),
    };
  }
  if (blacklisted.length > 0) {
    return { level: "High", color: "#B3121B", reasons: [`${blacklisted.length} of ${stats.txnCount} transaction(s) touch a FATF-blacklisted jurisdiction`], patternIds: [] };
  }
  if (warningTxns.length > 0) {
    const flagCounts = new Map<string, number>();
    for (const t of warningTxns) for (const f of riskFlagsForTxn(t)) flagCounts.set(f, (flagCounts.get(f) ?? 0) + 1);
    return {
      level: "Medium",
      color: "#B8720A",
      reasons: Array.from(flagCounts.entries()).map(([f, n]) => `${f}: ${n} transaction(s)`),
      patternIds: [],
    };
  }
  if (edge.llm_risk_level === "Medium" || edge.llm_risk_level === "Low") {
    return { level: edge.llm_risk_level, color: "#B8720A", reasons: [edge.llm_rationale ?? "Flagged by the AI decision engine."], patternIds: [] };
  }
  return { level: "Low", color: "#9AA0A6", reasons: [`${stats.txnCount} routine transaction(s), no risk flags raised`], patternIds: [] };
}

/** A correspondent/cover-payment leg has no backing rows in `transactions` — it's
 * revealed only via SWIFT gpi correspondent-banking data (CorrespondentTransactionRecord),
 * never a TransactionRecord[]. Special-cased the same way PRIOR_CASE_LINK is above,
 * rather than force-fitting it into the transaction-shaped EdgeStats/computeEdgeRisk path. */
export function computeCorrespondentLegRisk(
  leg: CorrespondentTransactionRecord,
  patterns: PatternRecord[],
  patternColorFor: (patternType: string) => string
): EdgeRiskInfo {
  const matchedPatterns = patterns.filter((p) => p.correspondent_txn_ids.includes(leg.correspondent_txn_id));
  if (matchedPatterns.length > 0) {
    const first = matchedPatterns[0];
    return {
      level: "Critical",
      color: patternColorFor(first.pattern_type),
      reasons: matchedPatterns.map(
        (p) => `Corroborates the ${p.pattern_type.replace(/_/g, " ")} pattern — this leg is not visible in the subject's own transaction history`
      ),
      patternIds: matchedPatterns.map((p) => p.pattern_id),
    };
  }
  return {
    level: "High",
    // Literal hex, not var() — see the canvas-rendering note above.
    color: "#0E5C87",
    reasons: ["Revealed only via SWIFT gpi correspondent-banking tracking — not visible in the subject's own transaction history"],
    patternIds: [],
  };
}

export function buildCorrespondentLegNarrative(leg: CorrespondentTransactionRecord): string {
  return (
    `${leg.originator_name} forwarded $${leg.amount_usd.toLocaleString()} to ${leg.beneficiary_name} via a ` +
    `correspondent/cover payment leg — not visible in the subject's own transaction history, revealed only by ` +
    `SWIFT gpi tracking (${leg.swift_message_type ?? "correspondent leg"}).`
  );
}

export function buildEdgeNarrative(risk: EdgeRiskInfo, stats: EdgeStats): string {
  const amount = `$${stats.totalUsd.toLocaleString()}`;
  if (risk.level === "Critical") {
    return `${stats.ownerLabel} ↔ ${stats.counterpartyLabel}: ${risk.reasons.join("; ")} — flagged Critical and feeding directly into the structure score.`;
  }
  if (risk.level === "High") {
    return `${stats.ownerLabel} ↔ ${stats.counterpartyLabel}: ${risk.reasons[0]}, flagged High risk.`;
  }
  if (risk.level === "Medium") {
    return `${stats.ownerLabel} ↔ ${stats.counterpartyLabel}: ${risk.reasons.join("; ")} — flagged Medium risk, worth a closer look.`;
  }
  return `${stats.ownerLabel} ↔ ${stats.counterpartyLabel}: ${stats.txnCount} transaction(s) totaling ${amount}, all clean — no risk flags raised on either side.`;
}
