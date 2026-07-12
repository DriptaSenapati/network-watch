"use client";

import { useMemo } from "react";
import Link from "next/link";
import { Badge } from "@/components/data-display/Badge";
import { SLAPill } from "@/components/domain-scoring/SLAPill";
import { daysUntil } from "@/lib/date";
import type { CaseQueueRow } from "@/lib/db/types";

const PRIORITY_COLOR: Record<string, string> = {
  High: "var(--risk-sar)",
  Medium: "var(--risk-edd)",
  Low: "var(--risk-dismiss)",
};

const DECISION_TONE = { SAR: "sar", EDD: "edd", Dismiss: "dismiss" } as const;
const DECISION_ICON = { SAR: "▲", EDD: "●", Dismiss: "✓" } as const;

const HEADERS = ["Case", "Customer", "Priority", "Alert Score", "Due Date", "Status", "AI Insights", "Assigned To"];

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
                    textAlign: "left",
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
            {filtered.map((row, i) => {
              const isLast = i === filtered.length - 1;
              const processed = row.summary != null;
              const decision = row.recommendation?.decision as keyof typeof DECISION_TONE | undefined;
              return (
                <tr key={row.case.case_id} style={{ cursor: "pointer" }}>
                  <td style={cellStyle(isLast)} colSpan={HEADERS.length}>
                    <Link
                      href={`/cases/${row.case.case_id}/overview`}
                      style={{ display: "grid", gridTemplateColumns: "repeat(8, 1fr)", color: "inherit", textDecoration: "none" }}
                    >
                      <span style={{ fontWeight: 700, color: "var(--brand-red)" }}>{row.case.case_id}</span>
                      <span style={{ fontWeight: 600 }}>{row.customer.full_name}</span>
                      <span style={{ fontSize: 11, fontWeight: 700, color: PRIORITY_COLOR[row.case.case_priority] ?? "inherit" }}>
                        {row.case.case_priority}
                      </span>
                      <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 700 }}>
                        {processed ? Math.round(row.summary!.composite_score) : "—"}
                      </span>
                      <span>
                        <SLAPill daysLeft={daysUntil(row.case.case_due_date)} size="sm" />
                      </span>
                      <span style={{ fontSize: 12, fontWeight: 600 }}>{row.case.case_status}</span>
                      <span>
                        {decision ? (
                          <Badge tone={DECISION_TONE[decision]} icon={DECISION_ICON[decision]} size="sm">
                            {decision}
                          </Badge>
                        ) : (
                          <span style={{ color: "var(--grey-placeholder)" }}>—</span>
                        )}
                      </span>
                      <span>{row.case.assigned_investigator_id ?? "Unassigned"}</span>
                    </Link>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
