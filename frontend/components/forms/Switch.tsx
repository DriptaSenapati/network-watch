"use client";

import { ReactNode } from "react";

/**
 * Toggle switch for binary settings (e.g. SLA-at-risk filter toggle).
 */
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange?: () => void;
  label?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 8,
        fontSize: "var(--text-base)",
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <span
        onClick={disabled ? undefined : onChange}
        style={{
          width: 36,
          height: 20,
          borderRadius: "var(--radius-pill)",
          background: checked ? "var(--brand-red)" : "var(--grey-300)",
          position: "relative",
          transition: "background var(--duration-fast) var(--ease-standard)",
          flexShrink: 0,
        }}
      >
        <span
          style={{
            position: "absolute",
            top: 2,
            left: checked ? 18 : 2,
            width: 16,
            height: 16,
            borderRadius: "50%",
            background: "#fff",
            boxShadow: "var(--shadow-xs)",
            transition: "left var(--duration-fast) var(--ease-standard)",
          }}
        />
      </span>
      {label}
    </label>
  );
}
