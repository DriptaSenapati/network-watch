import { Fragment, type CSSProperties, type ReactNode } from "react";

/**
 * Two jobs on AI-generated narrative text, both aimed at "make it easy for the
 * investigator to scan":
 *
 * 1. humanizeJargon() — the LLM's own prose sometimes echoes raw dossier field
 *    names verbatim (e.g. "threshold_proximity_flag=true", "pep_flag=true",
 *    "CIRCULAR_FLOW") instead of describing them in plain language, since those
 *    are the literal JSON keys/enum values it was shown in the dossier. This
 *    rewrites known technical terms into investigator-readable phrasing, with a
 *    generic de-snake-case fallback for any term not explicitly enumerated below
 *    (so an unanticipated field name still reads as English, not code).
 * 2. HighlightedNarrative — bolds/chips the scannable facts (IDs, dates, money,
 *    the AI risk score fraction, percentages, counted quantities) in the
 *    now-humanized text. Case/entity/transaction IDs resolve to their real label
 *    via `labelById` when available (a raw NODE-CASE-2026-00470-CE-... string is
 *    exactly the kind of noise investigators don't want to read either) — falling
 *    back to a monospace ID chip only for references with no human label (patterns,
 *    alerts, bridges), where the ID itself is the only handle available.
 */

// ---------------------------------------------------------------------------
// 1. Jargon -> plain language
// ---------------------------------------------------------------------------

const FIELD_GLOSSARY: Record<string, string> = {
  // Transaction-level flags
  threshold_proximity_flag: "an amount just below the reporting threshold",
  high_value_flag: "high-value",
  round_number_flag: "a round-number amount",
  cash_transaction_flag: "a cash transaction",
  new_counterparty_flag: "a first-time counterparty",
  unusual_channel_flag: "an unusual channel",
  unusual_time_flag: "an unusual time",
  high_risk_country_flag: "a high-risk country",
  fatf_greylist_country_flag: "an FATF grey-listed country",
  fatf_blacklist_country_flag: "an FATF black-listed country",
  belongs_to_pattern: "part of a detected pattern",
  debit_credit_indicator: "debit/credit direction",
  // Entity-level flags
  sanctions_flag: "a sanctions hit",
  pep_flag: "a politically exposed person (PEP)",
  pep_tier: "PEP tier",
  adverse_media_severity: "adverse media exposure",
  internal_watchlist_flag: "an internal watchlist match",
  fatf_country_flag: "FATF-listed country exposure",
  kyc_gap_flag: "a KYC gap",
  kyc_status: "KYC status",
  customer_risk_rating: "customer risk rating",
  shell_company_flag: "shell company characteristics",
  pattern_participant: "a pattern participant",
  is_supernode: "a collapsed group of routine counterparties",
  is_hsbc_customer: "an HSBC customer",
  visibility_tier: "visibility tier",
  watchlist_flags: "watchlist flags",
  hop: "network hop",
  // Case/pattern-level
  dra_corroborated: "corroborated by the DRA alert",
  dra_trigger_score_band: "DRA trigger score band",
  dra_primary_driver: "DRA primary driver",
  prior_case_link_count: "prior-case link count",
  cross_case_link_count: "cross-case link count",
  watchlist_hit_count: "watchlist hit count",
  tier1_node_count: "Tier-1 entity count",
  tier2_supernode_count: "Tier-2 supernode count",
  rejected_flag: "rejected",
  sla_breached_flag: "an SLA breach",
  escalated_flag: "escalated",
};

const PATTERN_TYPE_GLOSSARY: Record<string, string> = {
  CIRCULAR_FLOW: "circular flow",
  STRUCTURING: "structuring",
  PASS_THROUGH: "pass-through layering",
  MULE_FAN_IN: "mule fan-in",
  CROSS_CASE: "cross-case link",
};

// Single combined regex, single pass over the ORIGINAL text — deliberately not a
// series of sequential .replace() calls, which would let a later pass re-match
// text an earlier pass just produced (e.g. the glossary phrase for "hop" itself
// contains the word "hop", so a second pass would double up into "network network
// hop"). Distinct capture-group indices per alternative let the callback below
// tell which branch actually fired.
const JARGON_RE = new RegExp(
  "\\b([a-z][a-z0-9_]*)\\s*=\\s*(true|false)\\b" + // 1 kvBoolTerm, 2 kvBoolVal
    "|\\b([a-z][a-z0-9_]*)\\s*=\\s*([A-Za-z0-9.]+)\\b" + // 3 kvValTerm, 4 kvValVal
    "|\\b([A-Z][A-Z_]+)\\b" + // 5 patternType
    "|\\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\\b", // 6 snakeTerm (standalone, multi-segment only)
  "g"
);

export function humanizeJargon(text: string): string {
  return text.replace(
    JARGON_RE,
    (match, kvBoolTerm, kvBoolVal, kvValTerm, kvValVal, patternType, snakeTerm) => {
      if (kvBoolTerm !== undefined) {
        const key = kvBoolTerm.toLowerCase();
        if (!(key in FIELD_GLOSSARY) && !key.includes("_")) return match;
        const phrase = FIELD_GLOSSARY[key] ?? key.replace(/_/g, " ");
        return kvBoolVal.toLowerCase() === "true" ? phrase : `no ${phrase}`;
      }
      if (kvValTerm !== undefined) {
        const key = kvValTerm.toLowerCase();
        if (!(key in FIELD_GLOSSARY) && !key.includes("_")) return match;
        const phrase = FIELD_GLOSSARY[key] ?? key.replace(/_/g, " ");
        return `${phrase}: ${kvValVal}`;
      }
      if (patternType !== undefined) {
        return PATTERN_TYPE_GLOSSARY[patternType] ?? match;
      }
      if (snakeTerm !== undefined) {
        const key = snakeTerm.toLowerCase();
        return FIELD_GLOSSARY[key] ?? snakeTerm.replace(/_/g, " ");
      }
      return match;
    }
  );
}

// ---------------------------------------------------------------------------
// 2. Scannable-fact highlighting
// ---------------------------------------------------------------------------

type HighlightKind = "id" | "date" | "money" | "score" | "percent" | "count";

const RULES: { kind: HighlightKind; pattern: string }[] = [
  { kind: "id", pattern: "\\b(?:CASE|TXN|CBTXN|NODE|EDGE|PAT|ALR|BRG|CE|CUST|SAR)-[A-Za-z0-9-]+\\b" },
  { kind: "date", pattern: "\\b\\d{4}-\\d{2}-\\d{2}\\b" },
  {
    kind: "money",
    pattern:
      "(?:USD|GBP|EUR|AED|AUD|CHF)\\s?\\$?\\d{1,3}(?:,\\d{3})*(?:\\.\\d+)?|\\$\\d{1,3}(?:,\\d{3})*(?:\\.\\d+)?",
  },
  { kind: "score", pattern: "\\b\\d+\\s?\\/\\s?100\\b" },
  { kind: "percent", pattern: "\\b\\d+(?:\\.\\d+)?%" },
  {
    // Digit or spelled-out number, optionally followed by up to 3 filler/modifier
    // words (e.g. "six separate hop-1 counterparties"), ending on a recognizable
    // counted noun — captures the whole descriptive phrase, not just the bare number.
    kind: "count",
    pattern:
      "\\b(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\\b(?:\\s+[a-zA-Z0-9-]+){0,3}\\s+" +
      "(?:transactions?|credits?|debits?|payments?|deposits?|transfers?|counterpart(?:y|ies)|senders?|" +
      "beneficiar(?:y|ies)|entit(?:y|ies)|legs?|days?|alerts?|patterns?|links?|hits?)\\b",
  },
];

const COMBINED = new RegExp(RULES.map((r) => `(?:${r.pattern})`).join("|"), "gi");

function classify(token: string): HighlightKind {
  for (const rule of RULES) {
    if (new RegExp(rule.pattern, "i").test(token)) return rule.kind;
  }
  return "count"; // unreachable — every match came from one of the RULES above
}

const STYLE: Record<HighlightKind, CSSProperties> = {
  id: {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: "0.9em",
    fontWeight: 600,
    background: "var(--grey-100)",
    padding: "1px 5px",
    borderRadius: 4,
  },
  date: { fontWeight: 700 },
  money: { fontWeight: 700, fontVariantNumeric: "tabular-nums" },
  score: { fontWeight: 700, color: "var(--brand-red)", fontVariantNumeric: "tabular-nums" },
  percent: { fontWeight: 700, fontVariantNumeric: "tabular-nums" },
  count: { fontWeight: 700 },
};

/**
 * Renders `text` — first de-jargoned, then with scannable facts bolded/chipped.
 * `labelById` (node_id/canonical_entity_id -> display label, from graph nodes)
 * resolves an ID token to the entity's real name instead of leaving it as a raw
 * NODE-.../CE-... string; IDs with no resolvable label (transactions, alerts,
 * patterns, bridges) keep the monospace chip, since the ID is the only handle.
 */
export function HighlightedNarrative({ text, labelById }: { text: string; labelById?: Record<string, string> }): ReactNode {
  const humanized = humanizeJargon(text);
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of humanized.matchAll(COMBINED)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(<Fragment key={key++}>{humanized.slice(last, start)}</Fragment>);
    const token = match[0];
    const kind = classify(token);
    const resolvedLabel = kind === "id" ? labelById?.[token] : undefined;
    nodes.push(
      resolvedLabel ? (
        <strong key={key++} style={{ color: "var(--ink-black)" }}>
          {resolvedLabel}
        </strong>
      ) : (
        <span key={key++} style={STYLE[kind]}>
          {token}
        </span>
      )
    );
    last = start + token.length;
  }
  if (last < humanized.length) nodes.push(<Fragment key={key++}>{humanized.slice(last)}</Fragment>);
  return <>{nodes}</>;
}
