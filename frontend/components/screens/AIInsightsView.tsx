"use client";

import { useRouter } from "next/navigation";
import { useState, type ComponentProps, type ReactNode } from "react";
import Link from "next/link";
import { Card } from "@/components/data-display/Card";
import { Badge } from "@/components/data-display/Badge";
import { Button } from "@/components/core/Button";
import { Icon } from "@/components/core/Icon";
import { Dialog } from "@/components/feedback/Dialog";
import { Select } from "@/components/forms/Select";
import { ScoreGauge } from "@/components/domain-scoring/ScoreGauge";
import { RiskBadge } from "@/components/domain-scoring/RiskBadge";
import { buildCompositeNarrative, humanize, round1 } from "@/lib/scoreNarrative";
import { formatDateTime } from "@/lib/date";
import type { AIRecommendationRecord, CaseNetworkSummaryRecord, PatternRecord } from "@/lib/db/types";

const REASON_CODES = [
  { label: "False positive — known pattern", value: "FALSE_POSITIVE" },
  { label: "Insufficient evidence", value: "INSUFFICIENT_EVIDENCE" },
  { label: "Mitigating documentation received", value: "MITIGATING_DOCS" },
];

const DECISION_OPTIONS = [
  { label: "SAR", value: "SAR" },
  { label: "EDD", value: "EDD" },
  { label: "Dismiss", value: "Dismiss" },
];

const PATTERN_LABEL: Record<string, string> = {
  CIRCULAR_FLOW: "Circular Flow",
  STRUCTURING: "Structuring",
  PASS_THROUGH: "Pass-Through Layering",
  MULE_FAN_IN: "Mule Fan-In",
  CROSS_CASE: "Cross-Case Link",
};

function SectionTitle({ icon, children }: { icon: ComponentProps<typeof Icon>["name"]; children: ReactNode }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
      <Icon name={icon} size={15} color="var(--text-secondary)" />
      <span style={{ fontSize: "var(--text-base)", fontWeight: 700 }}>{children}</span>
    </div>
  );
}

export function AIInsightsView({
  caseId,
  recommendation,
  summary,
  patterns,
  labelById,
}: {
  caseId: string;
  recommendation: AIRecommendationRecord;
  summary: CaseNetworkSummaryRecord | null;
  patterns: PatternRecord[];
  labelById: Record<string, string>;
}) {
  const router = useRouter();
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [reasonCode, setReasonCode] = useState(REASON_CODES[0].value);
  const [newDecision, setNewDecision] = useState(recommendation.decision);
  const [justification, setJustification] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [narrativeOpen, setNarrativeOpen] = useState(false);

  async function confirm() {
    setBusy(true);
    try {
      if (recommendation.decision === "SAR") {
        router.push(`/cases/${caseId}/sar-filing`);
        return;
      }
      await fetch(`/api/cases/${caseId}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ justification: "Confirmed by investigator — proceeding with AI recommendation." }),
      });
      setToast(`Case ${caseId} confirmed — recommendation recorded.`);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function submitOverride() {
    if (!justification.trim()) return;
    setBusy(true);
    try {
      await fetch(`/api/cases/${caseId}/override`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reasonCode, justification, newDecision }),
      });
      setOverrideOpen(false);
      setToast("Override recorded in the audit trail.");
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const sb = summary?.score_breakdown;
  const nonSubjectRows = (sb?.entity_breakdowns ?? []).filter((eb) => eb.hop > 0);
  const topEntities = [...nonSubjectRows].sort((a, b) => b.contribution - a.contribution).slice(0, 3);
  const subjectRow = sb?.entity_breakdowns.find((eb) => eb.hop === 0);

  return (
    <div style={{ padding: 28, maxWidth: 860, display: "flex", flexDirection: "column", gap: 20 }}>
      <div>
        <div style={{ fontSize: "var(--text-xl)", fontWeight: 700, marginBottom: 4 }}>AI Insights</div>
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          The decision, backed by the scores and evidence that produced it — not just a paragraph.
        </div>
      </div>

      {/* Headline: decision + confidence + composite */}
      <Card>
        <div style={{ display: "flex", gap: 24, alignItems: "center", flexWrap: "wrap" }}>
          {sb && <ScoreGauge score={sb.composite_score} band={sb.band} size={92} label="" />}
          <div style={{ flex: 1, minWidth: 260 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8, flexWrap: "wrap" }}>
              <RiskBadge decision={recommendation.decision} confidence={recommendation.confidence} size="lg" />
              <span style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
                {recommendation.model_used} · generated {formatDateTime(recommendation.created_at)}
              </span>
            </div>
            <div style={{ fontSize: "var(--text-base)", lineHeight: "var(--leading-relaxed)", color: "var(--ink-black)" }}>
              {sb ? buildCompositeNarrative(sb) : "Score breakdown not available for this case."}
            </div>
          </div>
        </div>
      </Card>

      {/* Evidence: subject + top contributing entities */}
      {sb && (
        <Card>
          <SectionTitle icon="users">Evidence — Who Drove This Score</SectionTitle>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {subjectRow && (
              <EvidenceRow
                label={`${labelById[subjectRow.canonical_entity_id] ?? "Subject"} (Subject)`}
                score={subjectRow.entity_score}
                contribution={subjectRow.contribution}
                topSignal={topSignalLabel(subjectRow.signals)}
              />
            )}
            {topEntities.length === 0 ? (
              <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>No counterparty carried a meaningful contribution.</div>
            ) : (
              topEntities.map((eb) => (
                <EvidenceRow
                  key={eb.canonical_entity_id}
                  label={`${labelById[eb.canonical_entity_id] ?? eb.canonical_entity_id} (Hop ${eb.hop})`}
                  score={eb.entity_score}
                  contribution={eb.contribution}
                  topSignal={topSignalLabel(eb.signals)}
                />
              ))
            )}
          </div>
          <Link href={`/cases/${caseId}/score`} style={{ display: "inline-flex", alignItems: "center", gap: 4, marginTop: 10, fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--brand-red)", textDecoration: "none" }}>
            View full score breakdown <Icon name="chevron-right" size={12} color="var(--brand-red)" />
          </Link>
        </Card>
      )}

      {/* Evidence: patterns */}
      <Card>
        <SectionTitle icon="git-branch">Evidence — Structural Patterns</SectionTitle>
        {patterns.length === 0 ? (
          <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
            No circular flow, structuring, pass-through, mule fan-in, or cross-case pattern was detected.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {patterns.map((p) => (
              <div key={p.pattern_id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "8px 0", borderBottom: "1px solid var(--border-default)" }}>
                <div>
                  <div style={{ fontSize: "var(--text-sm)", fontWeight: 600 }}>{PATTERN_LABEL[p.pattern_type] ?? p.pattern_type}</div>
                  <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>{p.description}</div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                  {p.dra_corroborated && (
                    <Badge tone="sanctions" size="sm" icon="◆">
                      DRA
                    </Badge>
                  )}
                  <span style={{ fontSize: "var(--text-xs)", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>+{Math.round(p.pattern_weight)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
        <Link href={`/cases/${caseId}/patterns`} style={{ display: "inline-flex", alignItems: "center", gap: 4, marginTop: 10, fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--brand-red)", textDecoration: "none" }}>
          View all patterns <Icon name="chevron-right" size={12} color="var(--brand-red)" />
        </Link>
      </Card>

      {/* Full narrative — supporting detail, not the headline */}
      <Card>
        <div onClick={() => setNarrativeOpen((v) => !v)} style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
          <Icon name={narrativeOpen ? "chevron-down" : "chevron-right"} size={16} color="var(--text-secondary)" />
          <span style={{ fontWeight: 700, fontSize: "var(--text-sm)" }}>Full Generated Narrative</span>
          <span style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>({recommendation.model_used})</span>
        </div>
        {narrativeOpen && (
          <p style={{ fontSize: "var(--text-sm)", lineHeight: "var(--leading-relaxed)", color: "var(--grey-800)", marginTop: 14, whiteSpace: "pre-wrap" }}>
            {recommendation.narrative}
          </p>
        )}
      </Card>

      <div style={{ display: "flex", gap: 12 }}>
        <Button variant="primary" onClick={confirm} disabled={busy}>
          Confirm Recommendation
        </Button>
        <Button variant="secondary" onClick={() => setOverrideOpen(true)} disabled={busy}>
          Override Decision
        </Button>
        {recommendation.decision === "SAR" && (
          <Link href={`/cases/${caseId}/sar-filing`}>
            <Button variant="danger">File SAR</Button>
          </Link>
        )}
      </div>
      {toast && <div style={{ fontSize: "var(--text-sm)", color: "var(--risk-dismiss)", fontWeight: 600 }}>{toast}</div>}

      <Dialog
        open={overrideOpen}
        title="Override AI Insights"
        onClose={() => setOverrideOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setOverrideOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={submitOverride} disabled={busy || !justification.trim()}>
              Record Override
            </Button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div>This override and its reason will be permanently recorded in the audit trail.</div>
          <Select label="New Decision" value={newDecision} onChange={(e) => setNewDecision(e.target.value as typeof newDecision)} options={DECISION_OPTIONS} />
          <Select label="Reason Code" value={reasonCode} onChange={(e) => setReasonCode(e.target.value)} options={REASON_CODES} />
          <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: "var(--text-sm)", fontWeight: 600 }}>
            Justification
            <textarea
              value={justification}
              onChange={(e) => setJustification(e.target.value)}
              style={{ minHeight: 70, padding: 10, border: "1px solid var(--border-strong)", borderRadius: "var(--radius-md)", fontFamily: "inherit" }}
              placeholder="Explain the basis for this override…"
            />
          </label>
        </div>
      </Dialog>
    </div>
  );
}

function topSignalLabel(signals: { signal: string; points: number; detail: string | null }[]): string | null {
  if (signals.length === 0) return null;
  const top = [...signals].sort((a, b) => b.points - a.points)[0];
  return `${humanize(top.signal)} (+${Math.round(top.points)})`;
}

function EvidenceRow({ label, score, contribution, topSignal }: { label: string; score: number; contribution: number; topSignal: string | null }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "8px 0", borderBottom: "1px solid var(--border-default)" }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: "var(--text-sm)", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</div>
        {topSignal && <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>{topSignal}</div>}
      </div>
      <div style={{ fontSize: "var(--text-sm)", fontWeight: 700, fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>
        {Math.round(score)} → {round1(contribution)}
      </div>
    </div>
  );
}
