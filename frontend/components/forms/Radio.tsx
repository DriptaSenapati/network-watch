"use client";

import { ChangeEventHandler } from "react";

/**
 * Radio button for single-select option groups.
 */
export function Radio({
  label,
  checked,
  onChange,
  name,
  disabled = false,
}: {
  label: string;
  checked: boolean;
  onChange?: ChangeEventHandler<HTMLInputElement>;
  name: string;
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
          borderRadius: "50%",
          border: `1px solid ${checked ? "var(--brand-red)" : "var(--border-strong)"}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        {checked && <span style={{ width: 8, height: 8, borderRadius: "50%", background: "var(--brand-red)" }} />}
      </span>
      <input type="radio" name={name} checked={checked} onChange={onChange} disabled={disabled} style={{ display: "none" }} />
      {label}
    </label>
  );
}
