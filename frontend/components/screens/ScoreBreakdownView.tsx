"use client";

import { ReactNode, useState } from "react";
import { useRouter } from "next/navigation";
import { Card } from "@/components/data-display/Card";
import { Badge } from "@/components/data-display/Badge";
import { Button } from "@/components/core/Button";
import { Icon } from "@/components/core/Icon";
import { ScoreGauge } from "@/components/domain-scoring/ScoreGauge";
import { RISK_LEVEL_TONE, riskLevelForScore, SIGNAL_PHRASES, SAR_MIN, EDD_MIN } from "@/lib/networkRisk";
import { round1, humanize, buildCompositeNarrative } from "@/lib/scoreNarrative";
import { formatDateTime } from "@/lib/date";
import type { CaseNetworkSummaryRecord, EntityScoreBreakdown, ScoreBreakdown } from "@/lib/db/types";

const BAND_TONE: Record<string, "sar" | "edd" | "dismiss"> = { SAR: "sar", EDD: "edd", Dismiss: "dismiss" };

const WEIGHT_LABEL: Record<string, string> = {
  w1_subject: "Subject Risk",
  w2_max_contribution: "Highest Single Contribution",
  w3_top3_mean: "Top Contributors (avg of top 3)",
  w4_structure: "Network Structure",
};

const WEIGHT_VALUE_KEY: Record<string, keyof ScoreBreakdown> = {
  w1_subject: "subject_entity_score",
  w2_max_contribution: "max_contribution",
  w3_top3_mean: "top3_mean_contribution",
  w4_structure: "structure_score",
};

// Why/how captions per SCORING_RULES.md — the rule itself is static (weights/formulas
// are config-driven and read live everywhere above), but the reasoning behind each
// rule is worth stating once per component so an investigator doesn't have to already
// know the model to trust the number.
const WEIGHT_COMMENT: Record<string, string> = {
  w1_subject: "The subject's own entity score — signals found directly on the subject (pattern participation, prior-case history, behavioral anomalies).",
  w2_max_contribution: "The single riskiest counterparty's post-decay contribution. Weighted highest on purpose: one sanctioned or pattern-linked entity must dominate the score even among many clean counterparties — a plain average across the network would dilute it away.",
  w3_top3_mean: "Mean of the 3 highest counterparty contributions. Captures breadth — how widely risk is spread across the network — which max_contribution alone can't see (a network with 5 moderately risky counterparties vs. 1 would score identically under max alone).",
  w4_structure: "Derived from detected multi-transaction patterns (circular flow, structuring, pass-through, mule fan-in, cross-case), corroborated by DRA typology tags where present.",
};

const CASE_BONUS_COMMENT: Record<string, string> = {
  sanctions_hop_le_1: "Flat bonus, not scaled by any weight — extra credit for the subject's close proximity (≤ 1 hop) to a sanctioned entity, on top of whatever that entity already contributed via Highest Single Contribution.",
  pep_tier1_hop_le_1: "Flat bonus, not scaled by any weight — extra credit for the subject's close proximity (≤ 1 hop) to a Tier-1 PEP, on top of whatever that entity already contributed via Highest Single Contribution.",
};

// A calculation callout is not a risk-status signal, so it deliberately does not
// borrow from the risk palette (sar/edd/dismiss/sanctions) or brand-red (reserved for
// chrome/actions) — a slate-blue accent, used only here, keeps "this is a formula"
// visually distinct from any risk-band meaning.
const FORMULA_ACCENT = "#33547A";
const FORMULA_ACCENT_TINT = "#EAF0F6";

export function ScoreBreakdownView({
  caseId,
  summary,
  labelById,
}: {
  caseId: string;
  summary: CaseNetworkSummaryRecord;
  labelById: Record<string, string>;
}) {
  const { score_breakdown: sb } = summary;
  const nonSubjectRows = sb.entity_breakdowns.filter((eb) => eb.hop > 0);
  const rankedContributions = [...nonSubjectRows].sort((a, b) => b.contribution - a.contribution);
  const maxRow = rankedContributions[0];
  const top3Ids = new Set(rankedContributions.slice(0, 3).map((r) => r.canonical_entity_id));
  const topRowForExpand = [...sb.entity_breakdowns].sort((a, b) => b.contribution - a.contribution)[0];

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(topRowForExpand ? [topRowForExpand.canonical_entity_id] : []));
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div style={{ padding: 28, display: "flex", flexDirection: "column", gap: 24, maxWidth: 1040 }}>
      <div>
        <div style={{ fontSize: "var(--text-xl)", fontWeight: 700, marginBottom: 4 }}>Score Breakdown</div>
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          Full three-level calculation — entity → network-adjusted contribution → composite case score. Every number below is the live output of the
          scoring engine, never hardcoded.
        </div>
      </div>

      <HeadlineBanner sb={sb} />
      <CompositeSection sb={sb} />
      <ContributionsSection sb={sb} labelById={labelById} maxId={maxRow?.canonical_entity_id} top3Ids={top3Ids} expanded={expanded} onToggle={toggle} />
      <StructureSection sb={sb} caseId={caseId} />
      <GlossarySection sb={sb} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Section 1 — headline verdict + band-position meter
// ---------------------------------------------------------------------------

function HeadlineBanner({ sb }: { sb: ScoreBreakdown }) {
  return (
    <Card>
      <div style={{ display: "flex", gap: 28, alignItems: "center", flexWrap: "wrap" }}>
        <ScoreGauge score={sb.composite_score} band={sb.band} size={140} label="Composite Score" />
        <div style={{ flex: 1, minWidth: 280 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
            <Badge tone={BAND_TONE[sb.band] ?? "neutral"}>{sb.band}</Badge>
            <span style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
              Config {sb.config_version} · computed {formatDateTime(sb.computed_at)}
            </span>
          </div>
          <div style={{ fontSize: "var(--text-base)", lineHeight: "var(--leading-relaxed)", color: "var(--ink-black)" }}>{buildCompositeNarrative(sb)}</div>
        </div>
      </div>
      <BandMeter score={sb.composite_score} />
    </Card>
  );
}

function BandMeter({ score }: { score: number }) {
  const clamped = Math.max(0, Math.min(100, score));
  return (
    <div style={{ position: "relative", height: 68, marginTop: 28 }}>
      <div title={`Composite score: ${Math.round(score)}`} style={{ position: "absolute", left: `${clamped}%`, top: 0, transform: "translateX(-50%)", display: "flex", flexDirection: "column", alignItems: "center" }}>
        <span style={{ fontSize: "var(--text-2xs)", fontWeight: 700, background: "var(--ink-black)", color: "#fff", padding: "2px 6px", borderRadius: "var(--radius-sm)", whiteSpace: "nowrap" }}>
          {Math.round(score)}
        </span>
        <div style={{ width: 0, height: 0, borderLeft: "4px solid transparent", borderRight: "4px solid transparent", borderTop: "5px solid var(--ink-black)", marginTop: 1 }} />
      </div>

      <div style={{ position: "absolute", left: 0, right: 0, top: 30, height: 14, borderRadius: "var(--radius-pill)", overflow: "hidden", display: "flex" }}>
        <div style={{ width: `${EDD_MIN}%`, background: "var(--risk-dismiss-tint)" }} />
        <div style={{ width: `${SAR_MIN - EDD_MIN}%`, background: "var(--risk-edd-tint)" }} />
        <div style={{ width: `${100 - SAR_MIN}%`, background: "var(--risk-sar-tint)" }} />
      </div>
      <div style={{ position: "absolute", left: `${EDD_MIN}%`, top: 26, width: 1, height: 22, background: "var(--border-strong)" }} />
      <div style={{ position: "absolute", left: `${SAR_MIN}%`, top: 26, width: 1, height: 22, background: "var(--border-strong)" }} />

      <div style={{ position: "absolute", left: 0, top: 52, fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>0 · Dismiss</div>
      <div style={{ position: "absolute", left: `${EDD_MIN}%`, top: 52, transform: "translateX(-50%)", fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>{EDD_MIN} · EDD</div>
      <div style={{ position: "absolute", left: `${SAR_MIN}%`, top: 52, transform: "translateX(-50%)", fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>{SAR_MIN} · SAR</div>
      <div style={{ position: "absolute", right: 0, top: 52, fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>100</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Section 2 — composite calculation (waterfall + formula table)
// ---------------------------------------------------------------------------

interface Segment {
  key: string;
  label: string;
  detail: string;
  amount: number;
}

function layoutSegments(segments: Segment[]): (Segment & { left: number; width: number })[] {
  let cursor = 0;
  return segments.map((s) => {
    const width = Math.max(0, s.amount);
    const left = cursor;
    cursor += width;
    return { ...s, left, width };
  });
}

function Waterfall({ segments }: { segments: Segment[] }) {
  const laidOut = layoutSegments(segments);

  return (
    <div style={{ marginBottom: 20 }}>
      <div style={{ position: "relative", height: 38 }}>
        <div style={{ position: "absolute", left: `${EDD_MIN}%`, top: 0, width: 1, height: 36, background: "var(--border-default)" }} />
        <div style={{ position: "absolute", left: `${SAR_MIN}%`, top: 0, width: 1, height: 36, background: "var(--border-default)" }} />
        <div style={{ position: "absolute", left: 0, right: 0, top: 8, height: 22 }}>
          {laidOut.map((s) => {
            const canLabelInside = s.width >= 7;
            return (
              <div
                key={s.key}
                title={`${s.label}: ${s.detail} = ${round1(s.amount)}`}
                style={{
                  position: "absolute",
                  left: `${s.left}%`,
                  width: `calc(${s.width}% - 2px)`,
                  height: 22,
                  background: "var(--grey-500)",
                  borderRadius: 4,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  overflow: "hidden",
                }}
              >
                {canLabelInside && <span style={{ fontSize: 10, color: "#fff", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{round1(s.amount)}</span>}
              </div>
            );
          })}
        </div>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px", marginTop: 8 }}>
        {laidOut.map((s) => (
          <span key={s.key} style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: "var(--grey-500)", display: "inline-block", flexShrink: 0 }} />
            {s.label}: {round1(s.amount)}
          </span>
        ))}
      </div>
    </div>
  );
}

function CompositeSection({ sb }: { sb: ScoreBreakdown }) {
  const w = sb.weights_applied;
  const parts = Object.entries(w).map(([key, weight]) => ({
    key,
    label: WEIGHT_LABEL[key] ?? key,
    weight,
    value: (sb[WEIGHT_VALUE_KEY[key] ?? "structure_score"] as number) ?? 0,
  }));
  const bonusEntries = Object.entries(sb.case_bonuses_applied);
  const segments: Segment[] = [
    ...parts.map((p) => ({ key: p.key, label: p.label, detail: `${p.weight} × ${round1(p.value)}`, amount: round1(p.weight * p.value) })),
    ...bonusEntries.map(([k, v]) => ({ key: k, label: humanize(k), detail: "case bonus", amount: round1(v) })),
  ];
  const weightedSum = parts.reduce((acc, p) => acc + p.weight * p.value, 0);
  const bonusSum = bonusEntries.reduce((a, [, v]) => a + v, 0);
  const raw = round1(weightedSum + bonusSum);

  return (
    <Card>
      <SectionHeading title="Level 3 — Composite Calculation" subtitle="Every weighted component, in the order it's summed, on the same 0–100 scale as the band thresholds above." />
      <Waterfall segments={segments} />

      <table style={{ width: "100%", fontSize: "var(--text-sm)", borderCollapse: "collapse", marginBottom: 14 }}>
        <thead>
          <tr>
            {["Component", "Weight", "Input Value", "Weighted Result"].map((h) => (
              <th key={h} style={{ textAlign: h === "Component" ? "left" : "right", padding: "6px 8px", color: "var(--text-secondary)", fontSize: 11, fontWeight: 700, borderBottom: "1px solid var(--border-default)" }}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {parts.map((p) => (
            <tr key={p.key}>
              <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", maxWidth: 260 }}>
                <div>{p.label}</div>
                {WEIGHT_COMMENT[p.key] && (
                  <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", fontWeight: 400, lineHeight: "var(--leading-relaxed)", marginTop: 2 }}>
                    {WEIGHT_COMMENT[p.key]}
                  </div>
                )}
              </td>
              <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", textAlign: "right", fontVariantNumeric: "tabular-nums", verticalAlign: "top" }}>{p.weight}</td>
              <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", textAlign: "right", fontVariantNumeric: "tabular-nums", verticalAlign: "top" }}>{round1(p.value)}</td>
              <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", verticalAlign: "top" }}>{round1(p.weight * p.value)}</td>
            </tr>
          ))}
          {bonusEntries.map(([k, v]) => (
            <tr key={k}>
              <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", maxWidth: 260 }}>
                <div>{humanize(k)} (bonus)</div>
                {CASE_BONUS_COMMENT[k] && (
                  <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", fontWeight: 400, lineHeight: "var(--leading-relaxed)", marginTop: 2 }}>
                    {CASE_BONUS_COMMENT[k]}
                  </div>
                )}
              </td>
              <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", textAlign: "right", verticalAlign: "top" }}>—</td>
              <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", textAlign: "right", verticalAlign: "top" }}>—</td>
              <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", verticalAlign: "top" }}>+{round1(v)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <Formula>{`raw composite = ${round1(weightedSum)}${bonusSum ? ` + ${round1(bonusSum)} (bonuses)` : ""} = ${raw}`}</Formula>
      <Formula strong>{`composite_score = min(100, ${raw}) = ${Math.round(sb.composite_score)}`}</Formula>
      <Formula>{`Bands: SAR ≥ ${SAR_MIN} · EDD ${EDD_MIN}–${SAR_MIN - 1} · Dismiss < ${EDD_MIN}`}</Formula>
      <Note>Fixed thresholds, based on configuration — never tuned per case. A sanctions or Tier-1 PEP hit within 1 hop of the subject is a backstop: it guarantees at least EDD even if the raw composite arithmetic alone lands below 40.</Note>
      {sb.overrides_triggered.length > 0 && (
        <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginTop: 4 }}>
          Override applied: {sb.overrides_triggered.join(", ")} — band raised from Dismiss to EDD due to a hard flag (sanctions or Tier-1 PEP) at hop ≤ 1.
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Section 3 — network-adjusted contributions (Level 1 + Level 2), one accordion
// row per entity, always-visible table framing
// ---------------------------------------------------------------------------

function DualBar({ entityScore, contribution }: { entityScore: number; contribution: number }) {
  return (
    <div style={{ width: 110, display: "flex", flexDirection: "column", gap: 3, flexShrink: 0 }} title={`Entity score ${Math.round(entityScore)} → contribution ${Math.round(contribution)}`}>
      <div style={{ height: 6, borderRadius: 3, background: "var(--grey-100)", position: "relative" }}>
        <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: `${Math.min(100, entityScore)}%`, background: "var(--grey-300)", borderRadius: 3 }} />
      </div>
      <div style={{ height: 6, borderRadius: 3, background: "var(--grey-100)", position: "relative" }}>
        <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: `${Math.min(100, contribution)}%`, background: "var(--grey-600)", borderRadius: 3 }} />
      </div>
    </div>
  );
}

function SignalTable({ signals }: { signals: EntityScoreBreakdown["signals"] }) {
  if (signals.length === 0) {
    return <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>No contributing signals — clean entity, no points added.</div>;
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      {signals.map((s, i) => (
        <div key={i} style={{ padding: "6px 0", borderBottom: "1px solid var(--border-default)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "var(--text-sm)" }}>
            <span>
              {humanize(s.signal)}
              {s.detail ? <span style={{ color: "var(--text-secondary)" }}> — {s.detail}</span> : null}
            </span>
            <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums", flexShrink: 0, marginLeft: 12 }}>+{Math.round(s.points)}</span>
          </div>
          {SIGNAL_PHRASES[s.signal] && (
            <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", marginTop: 2 }}>{SIGNAL_PHRASES[s.signal]}</div>
          )}
        </div>
      ))}
    </div>
  );
}

function EntityRow({
  eb,
  label,
  isSubject,
  isMax,
  isTop3,
  expanded,
  onToggle,
}: {
  eb: EntityScoreBreakdown;
  label: string;
  isSubject: boolean;
  isMax: boolean;
  isTop3: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const level = riskLevelForScore(eb.entity_score, eb.sanctions_floor_applied);
  const preFloorContribution = round1(eb.entity_score * eb.decay_factor);

  return (
    <div style={{ border: "1px solid var(--border-default)", borderRadius: "var(--radius-md)", marginBottom: 8, overflow: "hidden" }}>
      <div
        onClick={onToggle}
        style={{ padding: "12px 14px", cursor: "pointer", display: "flex", alignItems: "center", gap: 14, background: expanded ? "var(--grey-50)" : "var(--white)" }}
      >
        <Icon name={expanded ? "chevron-down" : "chevron-right"} size={16} color="var(--text-secondary)" />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontWeight: 600, fontSize: "var(--text-sm)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {label}
              {isSubject ? " (Subject)" : ""}
            </span>
            {isMax && (
              <Badge tone="brand" size="sm">
                Max Contribution
              </Badge>
            )}
            {isTop3 && !isMax && (
              <Badge tone="neutral" size="sm">
                Top 3
              </Badge>
            )}
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 4 }}>
            <Badge tone={RISK_LEVEL_TONE[level]} size="sm">
              {level}
            </Badge>
            <span style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>
              Hop {eb.hop}
              {eb.decay_exempt ? " · decay-exempt" : ""}
            </span>
          </div>
        </div>
        <DualBar entityScore={eb.entity_score} contribution={eb.contribution} />
        <div style={{ textAlign: "right", minWidth: 96, flexShrink: 0 }}>
          <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>Score → Contribution</div>
          <div style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
            {Math.round(eb.entity_score)} → {Math.round(eb.contribution)}
          </div>
        </div>
      </div>

      {expanded && (
        <div style={{ padding: 16, borderTop: "1px solid var(--border-default)" }}>
          <Section title="Level 1 — Entity Score">
            <Formula>
              {eb.sanctions_floor_applied
                ? `entity_score = max(sanctions_floor 90, Σ other signals) = ${Math.round(eb.entity_score)}`
                : `entity_score = min(100, Σ signal points) = ${Math.round(eb.entity_score)}`}
            </Formula>
            {eb.sanctions_floor_applied ? (
              <Note>Sanctions sets a floor, not an addend — a real sanctions hit can never be diluted below near-certain-SAR territory just because the rest of the signal list is thin.</Note>
            ) : (
              <Note>All signals below are additive, capped at 100.</Note>
            )}
            <SignalTable signals={eb.signals} />
          </Section>
          <Section title="Level 2 — Network-Adjusted Contribution">
            {eb.decay_exempt ? (
              <>
                <Formula>{`contribution = entity_score (no hop decay — hard-flag/pattern exempt) = ${Math.round(eb.entity_score)} × 1.00 = ${Math.round(eb.contribution)}`}</Formula>
                <Note>
                  Decay-exempt fires from either trigger — a sanctions hit at hop ≤ 1, or pattern participation at any hop — not necessarily both; check the
                  signals above to see which one applied here. Without this exemption, hop distance could pull a genuine sanctions hit below the SAR band,
                  which would be a modelling bug, not a feature.
                </Note>
              </>
            ) : (
              <>
                <Formula>{`contribution = entity_score × hop_decay^${eb.hop} = ${Math.round(eb.entity_score)} × ${eb.decay_factor.toFixed(2)} = ${preFloorContribution}`}</Formula>
                <Note>{`Each hop from the subject keeps only 60% of the prior hop's value (hop 1 = 60%, hop 2 = 36%, hop 3 = 21.6%, …) — distant, loosely-connected entities are discounted so they can't inflate the score as much as a direct counterparty.`}</Note>
              </>
            )}
            {eb.hard_flag_floor_applied && (
              <>
                <Formula strong>{`hard-flag floor applied: max(${preFloorContribution}, floor) = ${Math.round(eb.contribution)}`}</Formula>
                <Note>A hard-flagged entity&rsquo;s contribution (sanctions, Tier-1/2 PEP, or internal watchlist) can never fall below 40, even after decay — this floor stops a real watchlist hit from being diluted away purely by network distance.</Note>
              </>
            )}
          </Section>
        </div>
      )}
    </div>
  );
}

function ContributionsSection({
  sb,
  labelById,
  maxId,
  top3Ids,
  expanded,
  onToggle,
}: {
  sb: ScoreBreakdown;
  labelById: Record<string, string>;
  maxId: string | undefined;
  top3Ids: Set<string>;
  expanded: Set<string>;
  onToggle: (id: string) => void;
}) {
  return (
    <Card>
      <SectionHeading
        title="Level 1 & 2 — Entity Scores and Network-Adjusted Contributions"
        subtitle="Every entity in the network, its raw risk score, and what it shrinks (or doesn't) to after hop decay. Click a row for the full signal-by-signal math."
      />
      {sb.entity_breakdowns.map((eb) => (
        <EntityRow
          key={eb.canonical_entity_id}
          eb={eb}
          label={labelById[eb.canonical_entity_id] ?? eb.canonical_entity_id}
          isSubject={eb.hop === 0}
          isMax={eb.canonical_entity_id === maxId}
          isTop3={top3Ids.has(eb.canonical_entity_id)}
          expanded={expanded.has(eb.canonical_entity_id)}
          onToggle={() => onToggle(eb.canonical_entity_id)}
        />
      ))}
      <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", marginTop: 4 }}>
        <strong>Max Contribution</strong> and <strong>Top 3</strong> mark the entities selected for the Level 3 formula above — the subject is never eligible
        for either (it&rsquo;s scored separately as Subject Risk).
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Section 4 — network structure (pattern) score
// ---------------------------------------------------------------------------

function StructureSection({ sb, caseId }: { sb: ScoreBreakdown; caseId: string }) {
  const s = sb.structure_breakdown;
  const rawSum = round1(s.max_pattern_weight + s.other_pattern_weighted_sum + s.dra_corroboration_points + s.dra_standalone_points);
  const router = useRouter();

  return (
    <Card>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <SectionHeading title="Network Structure Score" subtitle="Derived from detected multi-transaction patterns, layered with DRA typology corroboration — DRA is an input here, never recomputed." />
        {s.matched_pattern_types.length > 0 && (
          <Button variant="secondary" size="sm" onClick={() => router.push(`/cases/${caseId}/network`)}>
            View on Graph
          </Button>
        )}
      </div>

      {s.matched_pattern_types.length === 0 ? (
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>No patterns detected in this case — structure score is 0.</div>
      ) : (
        <>
          <div style={{ display: "flex", flexDirection: "column", gap: 2, marginBottom: 14 }}>
            {s.matched_pattern_types.map((t, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: "var(--text-sm)", padding: "6px 0", borderBottom: "1px solid var(--border-default)" }}>
                <span>{humanize(t)}</span>
                <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{Math.round(s.matched_pattern_weights[i])}</span>
              </div>
            ))}
          </div>
          <Formula>{`max_pattern_weight = ${Math.round(s.max_pattern_weight)}`}</Formula>
          <Note>Only the single highest-weighted matched pattern counts at full value (Circular Flow 70, Structuring 65, Pass-through/Mule Fan-in 55, Cross-case 45).</Note>
          <Formula>{`+ other matched patterns (0.5× weight each) = ${round1(s.other_pattern_weighted_sum)}`}</Formula>
          <Note>Additional matched patterns count at half weight each — the worst pattern dominates, but stacking multiple patterns still adds up rather than being ignored.</Note>
          <Formula>{`+ DRA corroboration (0.5 × matched-pattern DRA weight) = ${round1(s.dra_corroboration_points)}`}</Formula>
          <Note>DRA&rsquo;s own typology tag adds half-credit on top of the graph-detected pattern — DRA corroborates the graph-derived finding, it is never re-derived or treated as ground truth on its own.</Note>
          <Formula>{`+ DRA standalone (dra_score × 15) = ${round1(s.dra_standalone_points)}`}</Formula>
          <Note>A flat bonus scaled to DRA&rsquo;s own alert score (0–100 → 0–15 pts), independent of whether a graph-derived pattern was also found.</Note>
          <Formula strong>{`= min(100, ${rawSum}) = ${Math.round(sb.structure_score)}`}</Formula>
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Section 5 — signal glossary (collapsed by default)
// ---------------------------------------------------------------------------

function GlossarySection({ sb }: { sb: ScoreBreakdown }) {
  const [open, setOpen] = useState(false);
  const seen = new Set<string>();
  for (const eb of sb.entity_breakdowns) for (const s of eb.signals) seen.add(s.signal);
  const signals = Array.from(seen).sort();

  if (signals.length === 0) return null;

  return (
    <Card>
      <div onClick={() => setOpen((v) => !v)} style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={16} color="var(--text-secondary)" />
        <span style={{ fontWeight: 700, fontSize: "var(--text-sm)" }}>Signal Glossary</span>
        <span style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>({signals.length} signal{signals.length === 1 ? "" : "s"} used in this case)</span>
      </div>
      {open && (
        <div style={{ marginTop: 14, display: "flex", flexDirection: "column", gap: 8 }}>
          {signals.map((sig) => (
            <div key={sig} style={{ fontSize: "var(--text-sm)" }}>
              <strong>{humanize(sig)}</strong>
              <span style={{ color: "var(--text-secondary)" }}> — {SIGNAL_PHRASES[sig] ?? "a scored risk signal on this entity."}</span>
            </div>
          ))}
        </div>
      )}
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

// A short why/how caption placed under a value or Formula — muted, never the value
// itself, so it reads as context rather than another number to parse.
function Note({ children }: { children: ReactNode }) {
  return (
    <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", lineHeight: "var(--leading-relaxed)", margin: "2px 0 10px" }}>
      {children}
    </div>
  );
}

function Formula({ children, strong = false }: { children: ReactNode; strong?: boolean }) {
  return (
    <div
      style={{
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: "var(--text-xs)",
        background: strong ? FORMULA_ACCENT_TINT : "var(--grey-50)",
        border: "1px solid var(--border-default)",
        borderLeft: `${strong ? 4 : 3}px solid ${FORMULA_ACCENT}`,
        borderRadius: "var(--radius-sm)",
        padding: "8px 10px",
        marginBottom: 6,
        fontWeight: strong ? 700 : 500,
        color: "var(--ink-black)",
      }}
    >
      {children}
    </div>
  );
}
