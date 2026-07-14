"use client";

import { ReactNode, useState } from "react";
import { useRouter } from "next/navigation";
import { Card } from "@/components/data-display/Card";
import { Badge } from "@/components/data-display/Badge";
import { Tag } from "@/components/data-display/Tag";
import { Button } from "@/components/core/Button";
import { Icon } from "@/components/core/Icon";
import { ScoreGauge } from "@/components/domain-scoring/ScoreGauge";
import { RiskBadge } from "@/components/domain-scoring/RiskBadge";
import { humanize, buildCompositeNarrative } from "@/lib/scoreNarrative";
import { HighlightedNarrative } from "@/lib/highlightNarrative";
import { formatDateTime } from "@/lib/date";
import type {
  AIRecommendationRecord,
  CaseDossier,
  DossierEntity,
  DossierPattern,
  DossierTransaction,
  RiskLevel,
} from "@/lib/db/types";

const BAND_TONE: Record<string, "sar" | "edd" | "dismiss"> = { SAR: "sar", EDD: "edd", Dismiss: "dismiss" };
const RISK_LEVEL_TONE: Record<RiskLevel, "sar" | "edd" | "dismiss"> = { High: "sar", Medium: "edd", Low: "dismiss" };

const PATTERN_LABEL: Record<string, string> = {
  CIRCULAR_FLOW: "Circular Flow",
  STRUCTURING: "Structuring",
  PASS_THROUGH: "Pass-Through Layering",
  MULE_FAN_IN: "Mule Fan-In",
  CROSS_CASE: "Cross-Case Link",
};

// A calculation/evidence callout is not a risk-status signal, so it deliberately
// does not borrow from the risk palette (sar/edd/dismiss/sanctions) or brand-red
// (reserved for chrome/actions) — a slate-blue accent, used only here.
const ACCENT = "#33547A";
const ACCENT_TINT = "#EAF0F6";

export function ScoreBreakdownView({
  caseId,
  dossier,
  recommendation,
}: {
  caseId: string;
  dossier: CaseDossier;
  recommendation: AIRecommendationRecord;
}) {
  const riskyEntityByNodeId = new Map(recommendation.risky_entities.map((re) => [re.node_id, re]));
  const nodeLabelById = new Map(dossier.entities.map((e) => [e.node_id, e.label]));
  // For HighlightedNarrative — resolves a raw NODE-.../CE-... id embedded in
  // AI-generated prose to the entity's real name, keyed both ways since the LLM
  // may reference either form.
  const labelById: Record<string, string> = {};
  for (const e of dossier.entities) {
    if (e.canonical_entity_id) labelById[e.canonical_entity_id] = e.label;
    labelById[e.node_id] = e.label;
  }

  return (
    <div style={{ padding: 28, display: "flex", flexDirection: "column", gap: 24, maxWidth: 1040 }}>
      <div>
        <div style={{ fontSize: "var(--text-xl)", fontWeight: 700, marginBottom: 4 }}>Score Breakdown</div>
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          The full case dossier — network topology, KYC/PEP/sanctions hits, transfer windows, prior/cross-case
          links, and detected patterns — that the AI Risk Decision Engine ({recommendation.model_used}) reasoned
          over to reach this decision, plus exactly which entities and connections it flagged and why.
        </div>
      </div>

      <HeadlineCard recommendation={recommendation} dossier={dossier} labelById={labelById} />
      <KeyEvidenceCard recommendation={recommendation} labelById={labelById} />
      <EntitiesCard dossier={dossier} riskyEntityByNodeId={riskyEntityByNodeId} />
      <PatternsCard dossier={dossier} caseId={caseId} />
      {dossier.prior_case_links.length > 0 && <PriorCaseLinksCard dossier={dossier} />}
      {recommendation.risky_edges.length > 0 && (
        <RiskyEdgesCard recommendation={recommendation} dossier={dossier} nodeLabelById={nodeLabelById} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Headline — decision, confidence, AI risk score, narrative
// ---------------------------------------------------------------------------

function HeadlineCard({
  recommendation,
  dossier,
  labelById,
}: {
  recommendation: AIRecommendationRecord;
  dossier: CaseDossier;
  labelById: Record<string, string>;
}) {
  return (
    <Card>
      <div style={{ display: "flex", gap: 28, alignItems: "center", flexWrap: "wrap" }}>
        <ScoreGauge score={recommendation.ai_risk_score} band={recommendation.decision} size={140} label="AI Risk Score" />
        <div style={{ flex: 1, minWidth: 280 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
            <Badge tone={BAND_TONE[recommendation.decision] ?? "neutral"}>{recommendation.decision}</Badge>
            <RiskBadge decision={recommendation.decision} confidence={recommendation.confidence} />
            <span style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
              {recommendation.model_used}
              {recommendation.temperature >= 0 ? ` (temperature ${recommendation.temperature})` : " (deterministic)"} · computed{" "}
              {formatDateTime(recommendation.created_at)}
            </span>
          </div>
          <div style={{ fontSize: "var(--text-base)", lineHeight: "var(--leading-relaxed)", color: "var(--ink-black)" }}>
            <HighlightedNarrative text={buildCompositeNarrative(recommendation)} labelById={labelById} />
          </div>
        </div>
      </div>
      <div style={{ display: "flex", gap: 16, marginTop: 18, paddingTop: 14, borderTop: "1px solid var(--border-default)", flexWrap: "wrap" }}>
        <MiniStat label="Watchlist Hits" value={dossier.watchlist_hit_count} />
        <MiniStat label="Tier-1 Entities" value={dossier.tier1_node_count} />
        <MiniStat label="Supernodes" value={dossier.tier2_supernode_count} />
        <MiniStat label="Patterns" value={dossier.patterns.length} />
        <MiniStat label="Prior/Cross-Case Links" value={dossier.prior_case_links.length} />
      </div>
      {recommendation.overrides_triggered.length > 0 && (
        <Note>
          Compliance override applied: {recommendation.overrides_triggered.join(", ")} — a hard flag (sanctions or
          Tier-1 PEP) at hop ≤ 1 raised the decision to at least EDD, regardless of the engine&rsquo;s own judgment.
        </Note>
      )}
    </Card>
  );
}

function MiniStat({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "var(--tracking-wide)" }}>
        {label}
      </div>
      <div style={{ fontSize: "var(--text-lg)", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{value}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Key evidence — the engine's own cited facts
// ---------------------------------------------------------------------------

function KeyEvidenceCard({
  recommendation,
  labelById,
}: {
  recommendation: AIRecommendationRecord;
  labelById: Record<string, string>;
}) {
  if (recommendation.key_evidence.length === 0) return null;
  return (
    <Card>
      <SectionHeading title="Key Evidence" subtitle="The specific facts the decision engine cited, grounded directly in the case dossier below." />
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {recommendation.key_evidence.map((e, i) => (
          <div key={i} style={{ fontSize: "var(--text-sm)", color: "var(--grey-800)", display: "flex", gap: 8, padding: "4px 0", borderBottom: "1px solid var(--border-default)" }}>
            <span style={{ color: ACCENT, flexShrink: 0 }}>—</span>
            <span><HighlightedNarrative text={e} labelById={labelById} /></span>
          </div>
        ))}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Entities — full dossier detail per entity, expandable to transactions
// ---------------------------------------------------------------------------

function TransactionRow({ t }: { t: DossierTransaction }) {
  const flags = [
    t.high_value_flag && "High Value",
    t.round_number_flag && "Round Number",
    t.threshold_proximity_flag && "Threshold Proximity",
    t.cash_transaction_flag && "Cash",
    t.new_counterparty_flag && "New Counterparty",
    t.unusual_channel_flag && "Unusual Channel",
    t.unusual_time_flag && "Unusual Time",
    t.high_risk_country_flag && "High-Risk Country",
    t.fatf_greylist_country_flag && "FATF Greylist",
    t.fatf_blacklist_country_flag && "FATF Blacklist",
  ].filter((f): f is string => !!f);

  return (
    <div style={{ padding: "8px 10px", borderRadius: "var(--radius-sm)", background: "var(--grey-50)", border: "1px solid var(--border-default)", marginBottom: 6 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10 }}>
        <span style={{ fontSize: "var(--text-xs)", fontWeight: 600 }}>
          {t.transaction_date} · {t.counterparty_name} {t.leg_kind === "CORRESPONDENT_LEG" ? "(correspondent leg)" : ""}
        </span>
        <span style={{ fontSize: "var(--text-sm)", fontWeight: 700, fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>
          ${t.amount_usd.toLocaleString()} {t.currency}
        </span>
      </div>
      {t.narrative && <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginTop: 2 }}>&ldquo;{t.narrative}&rdquo;</div>}
      {flags.length > 0 && (
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 6 }}>
          {flags.map((f) => (
            <Tag key={f}>{f}</Tag>
          ))}
        </div>
      )}
    </div>
  );
}

function EntityDetailPanel({ entity }: { entity: DossierEntity }) {
  return (
    <div style={{ padding: 16, borderTop: "1px solid var(--border-default)" }}>
      <Section title="KYC / Screening">
        <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "var(--text-sm)" }}>
          <Row label="Party type" value={entity.party_type ?? "Unknown"} />
          <Row label="HSBC customer" value={entity.is_hsbc_customer ? "Yes" : "No (external)"} />
          <Row label="KYC status" value={entity.kyc_status ?? "Not on file"} />
          {entity.kyc_gap_flag && <Row label="KYC gap" value="Yes" />}
          {entity.sanctions_flag && <Row label="Sanctions" value="Match" />}
          {entity.pep_flag && <Row label="PEP" value={`Tier ${entity.pep_tier ?? "—"}`} />}
          {entity.adverse_media_severity && <Row label="Adverse media" value={humanize(entity.adverse_media_severity)} />}
          {entity.internal_watchlist_flag && <Row label="Internal watchlist" value="Yes" />}
          {entity.fatf_country_flag && <Row label="FATF jurisdiction" value={humanize(entity.fatf_country_flag)} />}
          {entity.customer_risk_rating && <Row label="Customer risk rating" value={entity.customer_risk_rating} />}
          {entity.shell_company_flag != null && <Row label="Shell company flag" value={entity.shell_company_flag ? "Yes" : "No"} />}
        </div>
      </Section>
      {entity.transactions.length > 0 && (
        <Section title={`Transactions (${entity.transactions.length})`}>
          {entity.transactions.map((t) => (
            <TransactionRow key={t.transaction_id} t={t} />
          ))}
        </Section>
      )}
    </div>
  );
}

function EntityRow({
  entity,
  riskLevel,
  rationale,
  expanded,
  onToggle,
}: {
  entity: DossierEntity;
  riskLevel: RiskLevel | null;
  rationale: string | null;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <div style={{ border: "1px solid var(--border-default)", borderRadius: "var(--radius-md)", marginBottom: 8, overflow: "hidden" }}>
      <div
        onClick={onToggle}
        style={{ padding: "12px 14px", cursor: "pointer", display: "flex", alignItems: "center", gap: 14, background: expanded ? "var(--grey-50)" : "var(--white)" }}
      >
        <Icon name={expanded ? "chevron-down" : "chevron-right"} size={16} color="var(--text-secondary)" />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontWeight: 600, fontSize: "var(--text-sm)" }}>
              {entity.label}
              {entity.entity_type === "SUBJECT" ? " (Subject)" : ""}
            </span>
            {riskLevel && (
              <Badge tone={RISK_LEVEL_TONE[riskLevel]} size="sm">
                AI: {riskLevel}
              </Badge>
            )}
            {entity.pattern_participant && (
              <Badge tone="neutral" size="sm">
                Pattern participant
              </Badge>
            )}
            {entity.watchlist_flags.map((f) => (
              <Badge key={f} tone="sanctions" size="sm">
                {f}
              </Badge>
            ))}
          </div>
          <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", marginTop: 4 }}>
            Hop {entity.hop} · {entity.party_type ?? "Unknown"}
            {entity.is_supernode ? ` · ${entity.supernode_member_count ?? 0} collapsed transactions` : ""}
          </div>
          {rationale && <div style={{ fontSize: "var(--text-xs)", color: "var(--grey-700)", marginTop: 4 }}>{rationale}</div>}
        </div>
      </div>
      {expanded && !entity.is_supernode && <EntityDetailPanel entity={entity} />}
    </div>
  );
}

function EntitiesCard({
  dossier,
  riskyEntityByNodeId,
}: {
  dossier: CaseDossier;
  riskyEntityByNodeId: Map<string, AIRecommendationRecord["risky_entities"][number]>;
}) {
  const flaggedFirst = [...dossier.entities].sort((a, b) => {
    const aFlagged = riskyEntityByNodeId.has(a.node_id) ? 0 : 1;
    const bFlagged = riskyEntityByNodeId.has(b.node_id) ? 0 : 1;
    if (aFlagged !== bFlagged) return aFlagged - bFlagged;
    return a.hop - b.hop;
  });
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(flaggedFirst[0] ? [flaggedFirst[0].node_id] : []));
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <Card>
      <SectionHeading
        title="Network Entities"
        subtitle="Every entity in the case dossier — hop distance, tier, KYC/PEP/sanctions screening, and its own transaction line items. AI-flagged entities are listed first."
      />
      {flaggedFirst.map((entity) => {
        const risky = riskyEntityByNodeId.get(entity.node_id);
        return (
          <EntityRow
            key={entity.node_id}
            entity={entity}
            riskLevel={risky?.risk_level ?? null}
            rationale={risky?.rationale ?? null}
            expanded={expanded.has(entity.node_id)}
            onToggle={() => toggle(entity.node_id)}
          />
        );
      })}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Patterns — full participant + transaction detail per detected pattern
// ---------------------------------------------------------------------------

function PatternsCard({ dossier, caseId }: { dossier: CaseDossier; caseId: string }) {
  const router = useRouter();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <Card>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <SectionHeading
          title="Detected Patterns"
          subtitle="Multi-transaction structural patterns, already found by Pattern Detection before the AI Risk Decision Engine ever runs — layered with DRA typology corroboration where present."
        />
        {dossier.patterns.length > 0 && (
          <Button variant="secondary" size="sm" onClick={() => router.push(`/cases/${caseId}/network`)}>
            View on Graph
          </Button>
        )}
      </div>
      {dossier.patterns.length === 0 ? (
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          No circular flow, structuring, pass-through, mule fan-in, or cross-case pattern was detected.
        </div>
      ) : (
        dossier.patterns.map((p) => <PatternRow key={p.pattern_id} pattern={p} expanded={expanded.has(p.pattern_id)} onToggle={() => toggle(p.pattern_id)} />)
      )}
    </Card>
  );
}

function PatternRow({ pattern: p, expanded, onToggle }: { pattern: DossierPattern; expanded: boolean; onToggle: () => void }) {
  return (
    <div style={{ border: "1px solid var(--border-default)", borderRadius: "var(--radius-md)", marginBottom: 8, overflow: "hidden" }}>
      <div onClick={onToggle} style={{ padding: "12px 14px", cursor: "pointer", display: "flex", alignItems: "center", gap: 10, background: expanded ? "var(--grey-50)" : "var(--white)" }}>
        <Icon name={expanded ? "chevron-down" : "chevron-right"} size={16} color="var(--text-secondary)" />
        <div style={{ flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontWeight: 600, fontSize: "var(--text-sm)" }}>{PATTERN_LABEL[p.pattern_type] ?? p.pattern_type}</span>
            {p.dra_corroborated && (
              <Badge tone="sanctions" size="sm" icon="◆">
                DRA
              </Badge>
            )}
            <span style={{ fontSize: "var(--text-xs)", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>weight {Math.round(p.pattern_weight)}</span>
          </div>
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginTop: 2 }}>{p.description}</div>
        </div>
      </div>
      {expanded && (
        <div style={{ padding: 16, borderTop: "1px solid var(--border-default)" }}>
          <Section title={`Participants (${p.participants.length})`}>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {p.participants.map((e) => (
                <Tag key={e.node_id}>{e.label}</Tag>
              ))}
            </div>
          </Section>
          <Section title={`Transactions (${p.transactions.length})`}>
            {p.transactions.map((t) => (
              <TransactionRow key={t.transaction_id} t={t} />
            ))}
          </Section>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Prior/cross-case links
// ---------------------------------------------------------------------------

function PriorCaseLinksCard({ dossier }: { dossier: CaseDossier }) {
  return (
    <Card>
      <SectionHeading
        title="Prior &amp; Cross-Case Links"
        subtitle="Other cases linked to this one — either the same customer's own history, or a different case's subject whose network shares a canonical entity with this one (cross-case linkage)."
      />
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {dossier.prior_case_links.map((link, i) => (
          <div key={i} style={{ padding: "8px 0", borderBottom: "1px solid var(--border-default)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
              <span style={{ fontSize: "var(--text-sm)", fontWeight: 600 }}>{link.case_reference}</span>
              <Badge tone={link.linkage_level === "network" ? "brand" : "neutral"} size="sm">
                {link.linkage_level === "network" ? "Cross-Case" : "Same Customer"}
              </Badge>
            </div>
            <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginTop: 2 }}>
              {link.case_status === "Closed" ? (link.investigator_decision ?? "Closed, no decision on file") : `${link.case_status} — decision not yet final`}
              {" · "}{link.months_old} months ago
              {link.shared_entity_label ? ` · shared entity: ${link.shared_entity_label}` : ""}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Risky edges — the engine's flagged connections
// ---------------------------------------------------------------------------

function RiskyEdgesCard({
  recommendation,
  dossier,
  nodeLabelById,
}: {
  recommendation: AIRecommendationRecord;
  dossier: CaseDossier;
  nodeLabelById: Map<string, string>;
}) {
  const edgeById = new Map(dossier.edges.map((e) => [e.edge_id, e]));
  return (
    <Card>
      <SectionHeading title="Flagged Connections" subtitle="Specific edges the decision engine identified as risky, with its rationale for each." />
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {recommendation.risky_edges.map((re) => {
          const edge = edgeById.get(re.edge_id);
          const label = edge
            ? `${nodeLabelById.get(edge.source_node_id) ?? edge.source_node_id} ↔ ${nodeLabelById.get(edge.target_node_id) ?? edge.target_node_id}`
            : "Connection";
          return (
            <div key={re.edge_id} style={{ padding: "8px 0", borderBottom: "1px solid var(--border-default)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: "var(--text-sm)", fontWeight: 600 }}>{label}</span>
                <Badge tone={RISK_LEVEL_TONE[re.risk_level]} size="sm">
                  {re.risk_level}
                </Badge>
              </div>
              <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginTop: 2 }}>{re.rationale}</div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Shared presentation helpers
// ---------------------------------------------------------------------------

function SectionHeading({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ fontSize: "var(--text-md)", fontWeight: 700, marginBottom: 4 }}>{title}</div>
      <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>{subtitle}</div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div style={{ marginBottom: 18 }}>
      <div style={{ fontSize: "var(--text-2xs)", fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "var(--tracking-wide)", marginBottom: 8 }}>
        {title}
      </div>
      {children}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between" }}>
      <span style={{ color: "var(--text-secondary)" }}>{label}</span>
      <span style={{ fontWeight: 600 }}>{value}</span>
    </div>
  );
}

// A short why/how caption — muted, never the value itself.
function Note({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        fontSize: "var(--text-xs)",
        color: ACCENT,
        background: ACCENT_TINT,
        lineHeight: "var(--leading-relaxed)",
        margin: "14px 0 0",
        padding: "8px 10px",
        borderRadius: "var(--radius-sm)",
        borderLeft: `3px solid ${ACCENT}`,
      }}
    >
      {children}
    </div>
  );
}
