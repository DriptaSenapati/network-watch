/**
 * SLA countdown pill — turns amber then red as the due date approaches/breaches.
 */
export function SLAPill({ daysLeft, size = "md" }: { daysLeft: number; size?: "sm" | "md" }) {
  let tone = { bg: "var(--risk-dismiss-tint)", fg: "var(--risk-dismiss)", border: "var(--risk-dismiss-border)" };
  if (daysLeft <= 2) tone = { bg: "var(--risk-sar-tint)", fg: "var(--risk-sar)", border: "var(--risk-sar-border)" };
  else if (daysLeft <= 5) tone = { bg: "var(--risk-edd-tint)", fg: "var(--risk-edd)", border: "var(--risk-edd-border)" };

  const text = daysLeft <= 0 ? "SLA Breached" : `${daysLeft}d to SLA`;
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        padding: size === "sm" ? "2px 8px" : "3px 10px",
        fontSize: size === "sm" ? "var(--text-2xs)" : "var(--text-xs)",
        fontWeight: 700,
        borderRadius: "var(--radius-pill)",
        background: tone.bg,
        color: tone.fg,
        border: `1px solid ${tone.border}`,
        fontVariantNumeric: "tabular-nums",
      }}
    >
      {text}
    </span>
  );
}
