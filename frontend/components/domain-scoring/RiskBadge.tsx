const CONFIG = {
  SAR: { color: "var(--risk-sar)", tint: "var(--risk-sar-tint)", border: "var(--risk-sar-border)", label: "SAR", icon: "▲" },
  EDD: { color: "var(--risk-edd)", tint: "var(--risk-edd-tint)", border: "var(--risk-edd-border)", label: "EDD", icon: "●" },
  Dismiss: { color: "var(--risk-dismiss)", tint: "var(--risk-dismiss-tint)", border: "var(--risk-dismiss-border)", label: "Dismiss", icon: "✓" },
} as const;

/**
 * AI Insights decision badge with confidence indicator. This is the primary
 * decision artifact investigators act on — always render alongside the
 * one-line plain-English rationale, never as a bare color chip.
 */
export function RiskBadge({
  decision,
  confidence,
  size = "md",
}: {
  decision: keyof typeof CONFIG;
  confidence?: number;
  size?: "md" | "lg";
}) {
  const c = CONFIG[decision] ?? CONFIG.SAR;
  const big = size === "lg";
  return (
    <div
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 10,
        padding: big ? "10px 16px" : "6px 12px",
        background: c.tint,
        border: `1px solid ${c.border}`,
        borderRadius: "var(--radius-md)",
      }}
    >
      <span style={{ fontSize: big ? 20 : 14, color: c.color }}>{c.icon}</span>
      <div>
        <div style={{ fontSize: big ? "var(--text-lg)" : "var(--text-base)", fontWeight: 700, color: c.color, lineHeight: 1.1 }}>{c.label}</div>
        {confidence != null && (
          <div style={{ fontSize: "var(--text-2xs)", fontWeight: 600, color: "var(--text-secondary)", fontVariantNumeric: "tabular-nums" }}>
            {/* confidence is a 0-1 fraction from compute_confidence() in the backend
                (clamped 0.50-0.99), never a 0-100 number — scale it here at the
                display boundary. */}
            {Math.round(confidence * 100)}% confidence
          </div>
        )}
      </div>
    </div>
  );
}
