"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useMemo } from "react";
import Link from "next/link";
import { FaPlay } from "react-icons/fa";
import { MdOutlineReplay } from "react-icons/md";
import { Badge } from "@/components/data-display/Badge";
import { Button } from "@/components/core/Button";
import { SLAPill } from "@/components/domain-scoring/SLAPill";
import { daysUntil, formatDate } from "@/lib/date";
import type { CaseQueueRow } from "@/lib/db/types";

const PRIORITY_COLOR: Record<string, string> = {
  High: "var(--risk-sar)",
  Medium: "var(--risk-edd)",
  Low: "var(--risk-dismiss)",
};

const DECISION_TONE = { SAR: "sar", EDD: "edd", Dismiss: "dismiss" } as const;
const DECISION_ICON = { SAR: "▲", EDD: "●", Dismiss: "✓" } as const;

const HEADERS = ["Case", "Customer", "Priority", "Alert Score", "Due Date", "Status", "AI Insights", "Assigned To", "Actions"];

function cellStyle(isLast: boolean): React.CSSProperties {
  return { padding: "12px 16px", borderBottom: isLast ? "none" : "1px solid var(--border-default)" };
}

export function CaseQueueView({ rows, initialQuery }: { rows: CaseQueueRow[]; initialQuery: string }) {
  const filtered = useMemo(() => {
    const q = initialQuery.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) => r.case.case_id.toLowerCase().includes(q) || r.customer.full_name.toLowerCase().includes(q)
    );
  }, [rows, initialQuery]);

  return (
    <div style={{ padding: "24px 28px", display: "flex", flexDirection: "column", gap: 18, overflowY: "auto" }}>
      <div>
        <div style={{ fontSize: "var(--text-2xl)", fontWeight: 700 }}>Case Queue</div>
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          {filtered.length} of {rows.length} cases{initialQuery ? ` matching "${initialQuery}"` : " assigned"}
        </div>
      </div>

      <div style={{ background: "#fff", border: "1px solid var(--border-default)", borderRadius: "var(--radius-lg)", overflow: "hidden" }}>
        <table style={{ width: "100%", fontSize: "var(--text-sm)" }}>
          <thead>
            <tr style={{ background: "var(--grey-50)" }}>
              {HEADERS.map((h) => (
                <th
                  key={h}
                  style={{
                    textAlign: h === "Actions" ? "right" : "left",
                    padding: "10px 16px",
                    fontSize: 11,
                    fontWeight: 700,
                    color: "var(--text-secondary)",
                    borderBottom: "1px solid var(--border-default)",
                  }}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 && (
              <tr>
                <td colSpan={HEADERS.length} style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-secondary)" }}>
                  No cases match &ldquo;{initialQuery}&rdquo;.
                </td>
              </tr>
            )}
            {filtered.map((row, i) => (
              <CaseRow key={row.case.case_id} row={row} isLast={i === filtered.length - 1} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CaseRow({ row, isLast }: { row: CaseQueueRow; isLast: boolean }) {
  const router = useRouter();
  const decision = row.recommendation?.decision as keyof typeof DECISION_TONE | undefined;
  const isOpen = row.case.case_status === "Open";
  const [running, setRunning] = useState(false);
  const [error, setError] = useState(false);

  async function handleRun(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    setRunning(true);
    setError(false);
    try {
      const res = await fetch(`/api/cases/${row.case.case_id}/run`, { method: "POST" });
      if (!res.ok) throw new Error("run failed");
      router.refresh();
    } catch {
      setError(true);
    } finally {
      setRunning(false);
    }
  }

  return (
    <tr onClick={() => router.push(`/cases/${row.case.case_id}/overview`)} style={{ cursor: "pointer" }}>
      <td style={cellStyle(isLast)}>
        <span style={{ fontWeight: 700, color: "var(--brand-red)" }}>{row.case.case_id}</span>
      </td>
      <td style={cellStyle(isLast)}>
        <span style={{ fontWeight: 600 }}>{row.customer.full_name}</span>
      </td>
      <td style={cellStyle(isLast)}>
        <span style={{ fontSize: 11, fontWeight: 700, color: PRIORITY_COLOR[row.case.case_priority] ?? "inherit" }}>
          {row.case.case_priority}
        </span>
      </td>
      <td style={cellStyle(isLast)}>
        <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 700 }}>{row.case.dra_trigger_score}</span>
      </td>
      <td style={cellStyle(isLast)}>
        {row.case.case_status === "Open" ? (
          <SLAPill daysLeft={daysUntil(row.case.case_due_date)} size="sm" />
        ) : (
          <span style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", fontVariantNumeric: "tabular-nums" }}>
            Closed {row.case.case_close_date ? formatDate(row.case.case_close_date) : "—"}
          </span>
        )}
      </td>
      <td style={cellStyle(isLast)}>
        <span style={{ fontSize: 12, fontWeight: 600 }}>{row.case.case_status}</span>
      </td>
      <td style={cellStyle(isLast)}>
        <PipelineStatusCell
          caseStatus={row.case.case_status}
          caseCloseDate={row.case.case_close_date}
          investigatorDecision={row.case.investigator_decision as keyof typeof DECISION_TONE | null}
          decision={running ? undefined : decision}
          running={running}
        />
      </td>
      <td style={cellStyle(isLast)}>
        <Link href={`/cases/${row.case.case_id}/overview`} style={{ color: "inherit", textDecoration: "none" }}>
          {row.case.assigned_investigator_id ?? "Unassigned"}
        </Link>
      </td>
      <td style={{ ...cellStyle(isLast), textAlign: "right" }} onClick={(e) => e.stopPropagation()}>
        {isOpen && (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8 }}>
            {error && <span style={{ fontSize: "var(--text-2xs)", color: "var(--risk-sar)" }}>Failed — try again</span>}
            <Button variant="secondary" size="sm" onClick={handleRun} disabled={running}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {decision ? <MdOutlineReplay size={14} /> : <FaPlay size={12} />}
                {running ? "Running…" : decision ? "Re-run" : "Run"}
              </span>
            </Button>
          </div>
        )}
      </td>
    </tr>
  );
}

// Pipeline run status, for the "AI Insights" column — the Run/Re-run trigger itself
// lives in the row's dedicated Actions column at the far right. Open cases show
// the AI's decision (or "Not run"). Closed cases never show an AI decision — the
// pipeline intentionally skips AI assessment for them (see graph.py's conditional
// edge after network_intelligence_assembly) — instead showing the real, final
// decision already on file (Case.investigator_decision), or an explanatory line if
// the case was closed before any decision was recorded.
function PipelineStatusCell({
  caseStatus,
  caseCloseDate,
  investigatorDecision,
  decision,
  running,
}: {
  caseStatus: string;
  caseCloseDate: string | null;
  investigatorDecision: keyof typeof DECISION_TONE | null;
  decision: keyof typeof DECISION_TONE | undefined;
  running: boolean;
}) {
  if (running) {
    return (
      <Badge tone="neutral" size="sm">
        In Progress…
      </Badge>
    );
  }

  if (caseStatus !== "Open") {
    if (investigatorDecision) {
      return (
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 2 }}>
          <Badge tone={DECISION_TONE[investigatorDecision]} icon={DECISION_ICON[investigatorDecision]} size="sm">
            {investigatorDecision}
          </Badge>
          <span style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>
            Filed {caseCloseDate ? formatDate(caseCloseDate) : "previously"}
          </span>
        </div>
      );
    }
    return (
      <span style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>
        Case was processed on {caseCloseDate ? formatDate(caseCloseDate) : "an earlier date"} — AI run skipped
        (non-mandatory for closed cases).
      </span>
    );
  }

  return decision ? (
    <Badge tone={DECISION_TONE[decision]} icon={DECISION_ICON[decision]} size="sm">
      {decision}
    </Badge>
  ) : (
    <span style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>Not run</span>
  );
}
