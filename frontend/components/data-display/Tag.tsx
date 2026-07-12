"use client";

import { MouseEventHandler, ReactNode } from "react";

/**
 * Small removable/plain tag — used for flags on transaction rows, filter chips.
 */
export function Tag({
  children,
  onRemove,
  tone = "neutral",
}: {
  children: ReactNode;
  onRemove?: MouseEventHandler<HTMLSpanElement>;
  tone?: "neutral" | "brand";
}) {
  const map = {
    neutral: { bg: "var(--grey-100)", fg: "var(--grey-700)" },
    brand: { bg: "var(--brand-red-tint)", fg: "var(--brand-red)" },
  } as const;
  const t = map[tone];
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "3px 8px",
        fontSize: "var(--text-xs)",
        fontWeight: 500,
        borderRadius: "var(--radius-sm)",
        background: t.bg,
        color: t.fg,
      }}
    >
      {children}
      {onRemove && (
        <span onClick={onRemove} style={{ cursor: "pointer", opacity: 0.6 }}>
          ✕
        </span>
      )}
    </span>
  );
}
