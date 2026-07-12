import { ReactNode } from "react";

const TONE = {
  neutral: { bg: "var(--grey-100)", fg: "var(--grey-700)", border: "var(--grey-200)" },
  brand: { bg: "var(--brand-red-tint)", fg: "var(--brand-red)", border: "var(--brand-red)" },
  sar: { bg: "var(--risk-sar-tint)", fg: "var(--risk-sar)", border: "var(--risk-sar-border)" },
  edd: { bg: "var(--risk-edd-tint)", fg: "var(--risk-edd)", border: "var(--risk-edd-border)" },
  dismiss: { bg: "var(--risk-dismiss-tint)", fg: "var(--risk-dismiss)", border: "var(--risk-dismiss-border)" },
  sanctions: { bg: "var(--risk-sanctions-tint)", fg: "var(--risk-sanctions)", border: "var(--risk-sanctions-border)" },
} as const;

/**
 * Status/label badge. For risk tones (sar/edd/dismiss/sanctions) ALWAYS pair
 * with the `icon` prop — color alone must never be the only signal (accessibility).
 */
export function Badge({
  children,
  tone = "neutral",
  icon = null,
  size = "md",
}: {
  children: ReactNode;
  tone?: keyof typeof TONE;
  icon?: ReactNode;
  size?: "sm" | "md";
}) {
  const t = TONE[tone] ?? TONE.neutral;
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        padding: size === "sm" ? "2px 8px" : "4px 10px",
        fontSize: size === "sm" ? "var(--text-2xs)" : "var(--text-xs)",
        fontWeight: 700,
        letterSpacing: "var(--tracking-wide)",
        textTransform: "uppercase",
        borderRadius: "var(--radius-pill)",
        background: t.bg,
        color: t.fg,
        border: `1px solid ${t.border}`,
      }}
    >
      {icon}
      {children}
    </span>
  );
}
