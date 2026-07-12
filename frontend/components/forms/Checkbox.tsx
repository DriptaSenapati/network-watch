"use client";

import { ChangeEventHandler } from "react";

/**
 * Checkbox for filter panels and multi-select rows.
 */
export function Checkbox({
  label,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  checked: boolean;
  onChange?: ChangeEventHandler<HTMLInputElement>;
  disabled?: boolean;
}) {
  return (
    <label
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 8,
        fontSize: "var(--text-base)",
        color: disabled ? "var(--grey-placeholder)" : "var(--ink-black)",
        cursor: disabled ? "not-allowed" : "pointer",
      }}
    >
      <span
        style={{
          width: 16,
          height: 16,
          borderRadius: "var(--radius-sm)",
          border: `1px solid ${checked ? "var(--brand-red)" : "var(--border-strong)"}`,
          background: checked ? "var(--brand-red)" : "var(--white)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        {checked && (
          <svg width="10" height="10" viewBox="0 0 16 16" fill="none">
            <path d="M3 8l3.5 3.5L13 5" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
      <input type="checkbox" checked={checked} onChange={onChange} disabled={disabled} style={{ display: "none" }} />
      {label}
    </label>
  );
}
