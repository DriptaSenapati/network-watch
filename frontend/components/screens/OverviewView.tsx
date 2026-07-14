import type { ReactNode, ComponentProps } from "react";
import Link from "next/link";
import { Card } from "@/components/data-display/Card";
import { Badge } from "@/components/data-display/Badge";
import { Tag } from "@/components/data-display/Tag";
import { Stagger } from "@/components/motion/Stagger";
import { Icon } from "@/components/core/Icon";
import { ScoreGauge } from "@/components/domain-scoring/ScoreGauge";
import { RiskBadge } from "@/components/domain-scoring/RiskBadge";
import { SLAPill } from "@/components/domain-scoring/SLAPill";
import { buildCompositeNarrative } from "@/lib/scoreNarrative";
import { HighlightedNarrative } from "@/lib/highlightNarrative";
import { formatDate, daysUntil } from "@/lib/date";
import type {
  CaseRecord,
  CustomerRecord,
  CaseNetworkSummaryRecord,
  AIRecommendationRecord,
  SarFilingRecord,
  PatternRecord,
  GraphNodeRecord,
  TransactionRecord,
  EntityConsolidationDetails,
} from "@/lib/db/types";

const PATTERN_LABEL: Record<string, string> = {
  CIRCULAR_FLOW: "Circular Flow",
  STRUCTURING: "Structuring",
  PASS_THROUGH: "Pass-Through Layering",
  MULE_FAN_IN: "Mule Fan-In",
  CROSS_CASE: "Cross-Case Link",
};

const ALL_PATTERN_TYPES = Object.keys(PATTERN_LABEL);

const WATCHLIST_FLAG_LABEL: Record<string, string> = {
  SANCTIONS: "Sanctions",
  PEP_TIER1: "Tier-1 PEP",
  PEP_TIER2: "Tier-2 PEP",
  INTERNAL_WATCHLIST: "Internal Watchlist",
};

const BAND_TONE: Record<string, "sar" | "edd" | "dismiss"> = { SAR: "sar", EDD: "edd", Dismiss: "dismiss" };
const DECISION_ICON: Record<string, string> = { SAR: "▲", EDD: "●", Dismiss: "✓" };

/**
 * Case landing page — one card per pipeline stage (Screening, Pattern Detection,
 * Network Construction, Risk Scoring, AI Insights), each showing that
 * module's real headline finding with a link into the tab that owns the detail.
 * No client-side state needed, so this stays a plain server component.
 */
export function OverviewView({
  caseId,
  caseRecord,
  customer,
  summary,
  recommendation,
  sarFiling,
  patterns,
  nodes,
  transactions,
  auditEntryCount,
  consolidation,
}: {
  caseId: string;
  caseRecord: CaseRecord;
  customer: CustomerRecord;
  summary: CaseNetworkSummaryRecord | null;
  recommendation: AIRecommendationRecord | null;
  sarFiling: SarFilingRecord | null;
  patterns: PatternRecord[];
  nodes: GraphNodeRecord[];
  transactions: TransactionRecord[];
  auditEntryCount: number;
  consolidation: EntityConsolidationDetails | null;
}) {
  // For HighlightedNarrative — resolves a raw NODE-.../CE-... id embedded in
  // AI-generated prose to the entity's real name (same pattern as ai/page.tsx).
  const labelById: Record<string, string> = {};
  for (const n of nodes) {
    if (n.canonical_entity_id) labelById[n.canonical_entity_id] = n.label;
    labelById[n.node_id] = n.label;
  }

  return (
    <div style={{ padding: 28, display: "flex", flexDirection: "column", gap: 20, maxWidth: 1200 }}>
      <div>
        <div style={{ fontSize: "var(--text-xl)", fontWeight: 700, marginBottom: 4 }}>Overview</div>
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          What the pipeline found, stage by stage — every card links to the full detail.
        </div>
      </div>

      <CaseSnapshotCard caseRecord={caseRecord} customer={customer} transactions={transactions} />

      <Stagger style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 20, alignItems: "start" }}>
        <ResolvedEntitiesCard caseId={caseId} consolidation={consolidation} />
        <ScreeningCard caseId={caseId} nodes={nodes} summary={summary} />
        <PatternDetectionCard caseId={caseId} patterns={patterns} />
        <NetworkConstructionCard caseId={caseId} summary={summary} nodes={nodes} />
        <RiskScoringCard caseId={caseId} caseRecord={caseRecord} recommendation={recommendation} labelById={labelById} />
        <AIInsightsCard caseId={caseId} caseRecord={caseRecord} recommendation={recommendation} sarFiling={sarFiling} />
      </Stagger>

      <Link
        href={`/cases/${caseId}/audit`}
        style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "var(--text-sm)", color: "var(--text-secondary)", textDecoration: "none" }}
      >
        <Icon name="file-text" size={14} color="var(--text-secondary)" />
        {auditEntryCount} pipeline step{auditEntryCount === 1 ? "" : "s"} logged — View Audit Trail
        <Icon name="chevron-right" size={14} color="var(--text-secondary)" />
      </Link>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared presentation helpers
// ---------------------------------------------------------------------------

function CardHeading({ icon, title, href }: { icon: ComponentProps<typeof Icon>["name"]; title: string; href: string }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Icon name={icon} size={16} color="var(--text-secondary)" />
        <span style={{ fontSize: "var(--text-base)", fontWeight: 700 }}>{title}</span>
      </div>
      <Link href={href} style={{ display: "flex", alignItems: "center", gap: 2, fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--brand-red)", textDecoration: "none" }}>
        View <Icon name="chevron-right" size={12} color="var(--brand-red)" />
      </Link>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", fontWeight: 600, textTransform: "uppercase", letterSpacing: "var(--tracking-wide)", marginBottom: 2 }}>
        {label}
      </div>
      <div style={{ fontSize: "var(--text-sm)", fontWeight: 600, color: "var(--ink-black)" }}>{value}</div>
    </div>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>{children}</div>;
}

/** Caps long narrative text to a fixed number of lines (rather than letting the
 * card — and its whole grid row, since siblings no longer stretch to match a tall
 * neighbor — grow to fit a full AI-generated paragraph) with a "See more" link
 * into the tab that owns the full detail. */
function ClampedText({ children, href, lines = 6 }: { children: ReactNode; href: string; lines?: number }) {
  return (
    <div style={{ fontSize: "var(--text-sm)", color: "var(--grey-700)", lineHeight: "var(--leading-relaxed)" }}>
      <div
        style={{
          display: "-webkit-box",
          WebkitLineClamp: lines,
          WebkitBoxOrient: "vertical",
          overflow: "hidden",
        }}
      >
        {children}
      </div>
      <Link
        href={href}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 2,
          marginTop: 8,
          fontSize: "var(--text-xs)",
          fontWeight: 700,
          color: "var(--brand-red)",
          textDecoration: "none",
        }}
      >
        See more <Icon name="chevron-right" size={12} color="var(--brand-red)" />
      </Link>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Case Snapshot — orienting facts, not a pipeline-stage finding
// ---------------------------------------------------------------------------

function CaseSnapshotCard({
  caseRecord: c,
  customer,
  transactions,
}: {
  caseRecord: CaseRecord;
  customer: CustomerRecord;
  transactions: TransactionRecord[];
}) {
  const totalVolumeUsd = transactions.reduce((sum, t) => sum + t.amount_usd, 0);

  return (
    <Card>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
        <div style={{ fontSize: "var(--text-base)", fontWeight: 700 }}>Case Snapshot</div>
        <SLAPill daysLeft={daysUntil(c.case_due_date)} />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 16 }}>
        <Stat label="Case Type" value={c.case_subtype ? `${c.case_type} — ${c.case_subtype}` : c.case_type} />
        <Stat label="Priority" value={c.case_priority} />
        <Stat label="Jurisdiction" value={c.case_jurisdiction} />
        <Stat label="Review Window" value={`${formatDate(c.review_period_start)} – ${formatDate(c.review_period_end)}`} />
        <Stat label="Assigned Team" value={c.assigned_team ?? c.assigned_investigator_id ?? "Unassigned"} />
        <Stat label="DRA Trigger Score" value={`${c.dra_trigger_score} (${c.dra_trigger_score_band})`} />
        <Stat label="Alerts on File" value={`${c.total_alerts}`} />
        <Stat
          label="Transactions Reviewed"
          value={`${transactions.length} · $${totalVolumeUsd.toLocaleString(undefined, { maximumFractionDigits: 0 })}`}
        />
        <Stat label="Customer" value={`${customer.full_name} (${customer.customer_type})`} />
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Entity Consolidation — resolved entity list (raw counterparty mentions ->
// stable canonical entities). Read from the entity_consolidation audit_trail
// entry, same source as the full Entity Consolidation tab.
// ---------------------------------------------------------------------------

const PARTY_TYPE_LABEL: Record<string, string> = {
  INDIVIDUAL: "Individual",
  CORPORATE: "Corporate",
  BANK: "Bank",
  UNKNOWN: "Unknown",
  INTERNAL_CUSTOMER: "HSBC Customer",
};

function ResolvedEntitiesCard({ caseId, consolidation }: { caseId: string; consolidation: EntityConsolidationDetails | null }) {
  if (!consolidation) {
    return (
      <Card>
        <CardHeading icon="users" title="Entity Consolidation" href={`/cases/${caseId}/consolidation`} />
        <EmptyState>No entity consolidation report available for this case yet.</EmptyState>
      </Card>
    );
  }

  const sortedEntities = [...consolidation.entities].sort((a, b) => {
    const aMulti = a.raw_name_variants.length > 1 ? 0 : 1;
    const bMulti = b.raw_name_variants.length > 1 ? 0 : 1;
    if (aMulti !== bMulti) return aMulti - bMulti;
    return a.canonical_name.localeCompare(b.canonical_name);
  });
  const visible = sortedEntities.slice(0, 5);

  return (
    <Card>
      <CardHeading icon="users" title="Entity Consolidation" href={`/cases/${caseId}/consolidation`} />
      <div style={{ fontSize: "var(--text-sm)", fontWeight: 600, marginBottom: 10 }}>
        {consolidation.case_entity_count} resolved entit{consolidation.case_entity_count === 1 ? "y" : "ies"} from{" "}
        {consolidation.case_raw_mention_count} raw mention{consolidation.case_raw_mention_count === 1 ? "" : "s"}
        {consolidation.consolidated_entity_count > 0 &&
          ` — ${consolidation.consolidated_entity_count} merged from multiple name variants`}
      </div>
      {visible.length === 0 ? (
        <EmptyState>No entities resolved for this case.</EmptyState>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {visible.map((e) => (
            <div key={e.canonical_entity_id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: "var(--text-sm)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {e.canonical_name}
                <span style={{ color: "var(--text-secondary)", fontSize: "var(--text-2xs)" }}> · {PARTY_TYPE_LABEL[e.entity_type] ?? e.entity_type}</span>
              </span>
              <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                {e.raw_name_variants.length > 1 && (
                  <Tag tone="brand">{e.raw_name_variants.length} mentions merged</Tag>
                )}
                {e.is_hsbc_customer && <Tag tone="neutral">HSBC Customer</Tag>}
              </div>
            </div>
          ))}
          {sortedEntities.length > visible.length && (
            <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
              +{sortedEntities.length - visible.length} more — see Entity Consolidation
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Screening & Watchlist (Counterparty Enrichment module)
// ---------------------------------------------------------------------------

function ScreeningCard({ caseId, nodes, summary }: { caseId: string; nodes: GraphNodeRecord[]; summary: CaseNetworkSummaryRecord | null }) {
  const flagged = nodes.filter((n) => n.entity_type === "COUNTERPARTY" && n.watchlist_flags.length > 0);

  return (
    <Card>
      <CardHeading icon="shield-alert" title="Screening & Watchlist" href={`/cases/${caseId}/network`} />
      <div style={{ fontSize: "var(--text-sm)", fontWeight: 600, marginBottom: 10 }}>
        {summary?.watchlist_hit_count ?? 0} watchlist hit{(summary?.watchlist_hit_count ?? 0) === 1 ? "" : "s"} among counterparties
      </div>
      {flagged.length === 0 ? (
        <EmptyState>No sanctions, PEP, or internal watchlist hits among counterparties.</EmptyState>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {flagged.slice(0, 5).map((n) => (
            <div key={n.node_id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: "var(--text-sm)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{n.label}</span>
              <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                {n.watchlist_flags.map((f) => (
                  <Tag key={f} tone="brand">
                    {WATCHLIST_FLAG_LABEL[f] ?? f.replace(/_/g, " ")}
                  </Tag>
                ))}
              </div>
            </div>
          ))}
          {flagged.length > 5 && (
            <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>+{flagged.length - 5} more — see Network</div>
          )}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Pattern Detection
// ---------------------------------------------------------------------------

function PatternDetectionCard({ caseId, patterns }: { caseId: string; patterns: PatternRecord[] }) {
  return (
    <Card>
      <CardHeading icon="git-branch" title="Pattern Detection" href={`/cases/${caseId}/patterns`} />
      {patterns.length === 0 ? (
        <EmptyState>
          Checked for {ALL_PATTERN_TYPES.map((t) => PATTERN_LABEL[t]).join(", ")} — none detected in the review window.
        </EmptyState>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {patterns.map((p) => (
            <div key={p.pattern_id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: "var(--text-sm)", fontWeight: 600 }}>{PATTERN_LABEL[p.pattern_type] ?? p.pattern_type}</span>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                {p.dra_corroborated && (
                  <Badge tone="sanctions" size="sm" icon="◆">
                    DRA-Corroborated
                  </Badge>
                )}
                <span style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", fontVariantNumeric: "tabular-nums" }}>
                  weight {Math.round(p.pattern_weight)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Network Construction
// ---------------------------------------------------------------------------

function NetworkConstructionCard({
  caseId,
  summary,
  nodes,
}: {
  caseId: string;
  summary: CaseNetworkSummaryRecord | null;
  nodes: GraphNodeRecord[];
}) {
  const supernode = nodes.find((n) => n.is_supernode);

  return (
    <Card>
      <CardHeading icon="share-2" title="Network Construction" href={`/cases/${caseId}/network`} />
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(100px, 1fr))", gap: 12, marginBottom: supernode ? 10 : 0 }}>
        <Stat label="Tier-1 Entities" value={`${summary?.tier1_node_count ?? 0}`} />
        <Stat label="Collapsed Supernodes" value={`${summary?.tier2_supernode_count ?? 0}`} />
        <Stat label="Prior Case Links" value={`${summary?.prior_case_link_count ?? 0}`} />
      </div>
      {supernode && (
        <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
          +{supernode.supernode_member_count ?? 0} routine transactions, ${(supernode.supernode_aggregate_amount_usd ?? 0).toLocaleString()}, collapsed
          into one supernode.
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// AI Risk Assessment (the decision itself — LLM at temperature 0, or the
// deterministic fallback engine)
// ---------------------------------------------------------------------------

function RiskScoringCard({
  caseId,
  caseRecord,
  recommendation,
  labelById,
}: {
  caseId: string;
  caseRecord: CaseRecord;
  recommendation: AIRecommendationRecord | null;
  labelById: Record<string, string>;
}) {
  const isOpen = caseRecord.case_status === "Open";
  const filedDecision = !isOpen ? caseRecord.investigator_decision : null;
  return (
    <Card>
      <CardHeading icon="bar-chart-2" title="AI Risk Assessment" href={`/cases/${caseId}/score`} />
      {recommendation ? (
        <div style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
          <ScoreGauge score={recommendation.ai_risk_score} band={recommendation.decision} size={80} label="" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <ClampedText href={`/cases/${caseId}/score`}>
              <HighlightedNarrative text={buildCompositeNarrative(recommendation)} labelById={labelById} />
            </ClampedText>
          </div>
        </div>
      ) : filedDecision ? (
        <EmptyState>
          Case closed — AI assessment skipped (non-mandatory for closed cases). Filed as{" "}
          <strong>{filedDecision}</strong>.
        </EmptyState>
      ) : !isOpen ? (
        <EmptyState>Case closed — AI assessment skipped, and no decision is on file.</EmptyState>
      ) : (
        <EmptyState>Decision not yet computed.</EmptyState>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// AI Insights
// ---------------------------------------------------------------------------

function AIInsightsCard({
  caseId,
  caseRecord,
  recommendation,
  sarFiling,
}: {
  caseId: string;
  caseRecord: CaseRecord;
  recommendation: AIRecommendationRecord | null;
  sarFiling: SarFilingRecord | null;
}) {
  if (!recommendation) {
    const isOpen = caseRecord.case_status === "Open";
    const filedDecision = !isOpen ? (caseRecord.investigator_decision as keyof typeof BAND_TONE | null) : null;
    return (
      <Card style={filedDecision ? { background: `var(--risk-${BAND_TONE[filedDecision] ?? "dismiss"}-tint)`, border: `1px solid var(--risk-${BAND_TONE[filedDecision] ?? "dismiss"}-border)` } : undefined}>
        <CardHeading icon="sparkles" title="AI Insights" href={`/cases/${caseId}/ai`} />
        {filedDecision ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 10 }}>
              <Badge tone={BAND_TONE[filedDecision] ?? "dismiss"} icon={DECISION_ICON[filedDecision] ?? "•"}>
                {filedDecision}
              </Badge>
              <span style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>filed decision</span>
            </div>
            <ClampedText href={`/cases/${caseId}/ai`}>
              {caseRecord.case_disposition ?? "Case closed before AI assessment — this is the investigator's own decision on file, not an AI recommendation."}
            </ClampedText>
          </>
        ) : !isOpen ? (
          <EmptyState>Case closed — AI assessment skipped, and no decision is on file.</EmptyState>
        ) : (
          <EmptyState>Recommendation not yet generated.</EmptyState>
        )}
      </Card>
    );
  }

  const rationale = recommendation.executive_summary;
  const tone = BAND_TONE[recommendation.decision] ?? "dismiss";

  return (
    <Card style={{ background: `var(--risk-${tone}-tint)`, border: `1px solid var(--risk-${tone}-border)` }}>
      <CardHeading icon="sparkles" title="AI Insights" href={`/cases/${caseId}/ai`} />
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 10 }}>
        <RiskBadge decision={recommendation.decision} confidence={recommendation.confidence} />
        <span style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>{recommendation.model_used}</span>
      </div>
      <div style={{ marginBottom: recommendation.decision === "SAR" ? 10 : 0 }}>
        <ClampedText href={`/cases/${caseId}/ai`}>{rationale}</ClampedText>
      </div>
      {recommendation.decision === "SAR" && (
        <Link
          href={`/cases/${caseId}/sar-filing`}
          style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "var(--text-xs)", fontWeight: 700, color: "var(--brand-red)", textDecoration: "none" }}
        >
          <Icon name="file-text" size={13} color="var(--brand-red)" />
          SAR Filing: {sarFiling?.filing_status ?? "Draft pending"} <Icon name="chevron-right" size={12} color="var(--brand-red)" />
        </Link>
      )}
    </Card>
  );
}
