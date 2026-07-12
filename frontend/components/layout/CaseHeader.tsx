import Link from "next/link";
import { ScoreGauge } from "@/components/domain-scoring/ScoreGauge";
import { RiskBadge } from "@/components/domain-scoring/RiskBadge";
import { SLAPill } from "@/components/domain-scoring/SLAPill";
import { Icon } from "@/components/core/Icon";
import { CaseTabsNav } from "@/components/layout/CaseTabsNav";
import { daysUntil } from "@/lib/date";
import type { CaseRecord, CustomerRecord, CaseNetworkSummaryRecord, AIRecommendationRecord } from "@/lib/db/types";

/**
 * Sticky case-detail header — persistent across every case sub-tab. Score gauge +
 * AI Insights badge + one-line rationale are the first thing seen (design's
 * "3-second triage" principle — see design/stitch_prompt.md's User Flow point 2).
 */
export function CaseHeader({
  caseRecord,
  customer,
  summary,
  recommendation,
  patternCount,
}: {
  caseRecord: CaseRecord;
  customer: CustomerRecord;
  summary: CaseNetworkSummaryRecord | null;
  recommendation: AIRecommendationRecord | null;
  patternCount: number;
}) {
  const rationale = recommendation?.narrative.split(/(?<=[.!?])\s/)[0] ?? "Analysis in progress.";

  return (
    <div style={{ background: "var(--white)", borderBottom: "1px solid var(--border-default)", flexShrink: 0 }}>
      <div style={{ padding: "18px 28px 14px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
          <Link href="/queue" title="Back to Case Queue" style={{ display: "flex" }}>
            <Icon name="chevron-right" size={18} color="var(--text-secondary)" strokeWidth={2} />
          </Link>
          <div
            style={{
              width: 48,
              height: 48,
              borderRadius: "50%",
              background: "var(--grey-100)",
              color: "var(--ink-black)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontSize: 15,
              border: "1px solid var(--border-default)",
            }}
          >
            {customer.full_name.split(" ").map((w) => w[0]).slice(0, 2).join("").toUpperCase()}
          </div>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: "var(--text-2xl)", fontWeight: 700, color: "var(--ink-black)" }}>{customer.full_name}</span>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  color: "var(--text-secondary)",
                  background: "var(--grey-100)",
                  padding: "3px 8px",
                  borderRadius: "var(--radius-pill)",
                }}
              >
                {customer.customer_type}
              </span>
              <span
                title={`Jurisdiction: ${caseRecord.case_jurisdiction}`}
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  color: "var(--grey-700)",
                  border: "1px solid var(--border-strong)",
                  padding: "2px 7px",
                  borderRadius: "var(--radius-sm)",
                  letterSpacing: "var(--tracking-wide)",
                }}
              >
                {caseRecord.case_jurisdiction}
              </span>
            </div>
            <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)", marginTop: 4, fontVariantNumeric: "tabular-nums" }}>
              {`Case Reference ${caseRecord.case_id} · Alert Score ${caseRecord.dra_trigger_score_band}`}
            </div>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 24 }}>
          <div style={{ textAlign: "right" }}>
            <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", fontWeight: 600, marginBottom: 4 }}>Due Date</div>
            <SLAPill daysLeft={daysUntil(caseRecord.case_due_date)} />
          </div>
          {summary && <ScoreGauge score={summary.composite_score} band={summary.band} size={92} label="" />}
          {recommendation && <RiskBadge decision={recommendation.decision} confidence={recommendation.confidence} size="lg" />}
        </div>
      </div>
      {recommendation && (
        <div style={{ padding: "0 28px 14px", display: "flex", alignItems: "center", gap: 8 }}>
          <Icon name="info" size={14} color="var(--text-secondary)" />
          <span style={{ fontSize: "var(--text-base)", color: "var(--grey-700)" }}>{rationale}</span>
        </div>
      )}
      <div style={{ padding: "0 28px" }}>
        <CaseTabsNav caseId={caseRecord.case_id} patternCount={patternCount} />
      </div>
    </div>
  );
}
