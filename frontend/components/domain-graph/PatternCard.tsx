"use client";

import { Fragment } from "react";

const ICON: Record<string, string> = {
  CIRCULAR_FLOW: "↻",
  STRUCTURING: "▦",
  PASS_THROUGH: "→",
  MULE_FAN_IN: "⇶",
  CROSS_CASE: "⛓",
};

/**
 * Pattern Detection card — one per detected multi-transaction pattern
 * (Circular Flow, Structuring, Pass-Through Layering, Mule Fan-In, Cross-Case Link).
 */
export function PatternCard({
  type,
  label,
  roles = [],
  confirmedByAlert = false,
  detectedByAI = false,
  contribution,
  onViewGraph,
}: {
  type: string;
  label: string;
  roles?: string[];
  confirmedByAlert?: boolean;
  detectedByAI?: boolean;
  contribution: number;
  onViewGraph: () => void;
}) {
  return (
    <div
      style={{
        background: detectedByAI ? "var(--grey-50)" : "var(--white)",
        border: detectedByAI ? "1px dashed var(--grey-400)" : "1px solid var(--border-default)",
        borderRadius: "var(--radius-lg)",
        padding: 16,
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span
            style={{
              width: 32,
              height: 32,
              borderRadius: "var(--radius-md)",
              background: "var(--brand-red-tint)",
              color: "var(--brand-red)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 16,
              fontWeight: 700,
            }}
          >
            {ICON[type] ?? "◆"}
          </span>
          <span style={{ fontSize: "var(--text-md)", fontWeight: 700, color: "var(--ink-black)" }}>{label}</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {detectedByAI && (
            <span
              title="Not caught by a deterministic detector — identified by the AI Risk Decision Engine reasoning over the case dossier."
              style={{
                fontSize: "var(--text-2xs)",
                fontWeight: 700,
                textTransform: "uppercase",
                padding: "3px 8px",
                borderRadius: "var(--radius-pill)",
                background: "var(--ink-black)",
                color: "var(--white)",
              }}
            >
              ✦ AI-Detected
            </span>
          )}
          {confirmedByAlert && (
            <span
              style={{
                fontSize: "var(--text-2xs)",
                fontWeight: 700,
                textTransform: "uppercase",
                padding: "3px 8px",
                borderRadius: "var(--radius-pill)",
                background: "var(--risk-dismiss-tint)",
                color: "var(--risk-dismiss)",
                border: "1px solid var(--risk-dismiss-border)",
              }}
            >
              Confirmed by Alert
            </span>
          )}
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {roles.map((r, i) => (
          <Fragment key={i}>
            <span
              style={{
                fontSize: "var(--text-xs)",
                fontWeight: 600,
                padding: "4px 10px",
                borderRadius: "var(--radius-pill)",
                background: "var(--grey-100)",
                color: "var(--grey-700)",
              }}
            >
              {r}
            </span>
            {i < roles.length - 1 && <span style={{ color: "var(--grey-400)" }}>→</span>}
          </Fragment>
        ))}
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          paddingTop: 8,
          borderTop: "1px solid var(--border-default)",
        }}
      >
        <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
          {detectedByAI ? (
            "Identified by the AI Risk Decision Engine — not part of the structure score formula."
          ) : (
            <>
              Structure score contribution:{" "}
              <strong style={{ color: "var(--ink-black)", fontVariantNumeric: "tabular-nums" }}>+{Math.round(contribution)}</strong>
            </>
          )}
        </div>
        <button
          onClick={onViewGraph}
          style={{ fontSize: "var(--text-xs)", fontWeight: 700, color: "var(--brand-red)", background: "none", border: "none", cursor: "pointer" }}
        >
          View on Graph →
        </button>
      </div>
    </div>
  );
}
