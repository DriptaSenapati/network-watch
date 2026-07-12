import { CSSProperties, ReactNode } from "react";

/**
 * Generic content container — the base surface for panels, list items, drawer sections.
 */
export function Card({
  children,
  padding = "md",
  style = {},
}: {
  children: ReactNode;
  padding?: "sm" | "md" | "lg";
  style?: CSSProperties;
}) {
  const pad = padding === "sm" ? 12 : padding === "lg" ? 24 : 16;
  return (
    <div
      style={{
        background: "var(--surface-card)",
        border: "1px solid var(--border-default)",
        borderRadius: "var(--radius-lg)",
        boxShadow: "var(--shadow-xs)",
        padding: pad,
        ...style,
      }}
    >
      {children}
    </div>
  );
}
