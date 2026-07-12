"use client";

import { ReactNode, useState } from "react";

/**
 * Hover tooltip — used for the "i" affordance next to scores/badges to
 * surface a one-line explanation before the user commits to a full drill-down click.
 */
export function Tooltip({
  children,
  label,
  side = "top",
}: {
  children: ReactNode;
  label: string;
  side?: "top" | "bottom";
}) {
  const [show, setShow] = useState(false);
  const pos =
    side === "top"
      ? { bottom: "125%", left: "50%", transform: "translateX(-50%)" }
      : { top: "125%", left: "50%", transform: "translateX(-50%)" };
  return (
    <span
      style={{ position: "relative", display: "inline-flex" }}
      onMouseEnter={() => setShow(true)}
      onMouseLeave={() => setShow(false)}
    >
      {children}
      {show && (
        <span
          style={{
            position: "absolute",
            ...pos,
            whiteSpace: "nowrap",
            background: "var(--ink-black)",
            color: "#fff",
            fontSize: "var(--text-xs)",
            fontWeight: 500,
            padding: "6px 10px",
            borderRadius: "var(--radius-sm)",
            zIndex: 50,
            boxShadow: "var(--shadow-md)",
          }}
        >
          {label}
        </span>
      )}
    </span>
  );
}
