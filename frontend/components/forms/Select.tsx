"use client";

import { ChangeEventHandler } from "react";

/**
 * Native-backed select dropdown with consistent chrome.
 */
export function Select({
  label,
  value,
  onChange,
  options,
  size = "md",
  disabled = false,
}: {
  label?: string;
  value: string;
  onChange?: ChangeEventHandler<HTMLSelectElement>;
  options: { label: string; value: string }[];
  size?: "sm" | "md";
  disabled?: boolean;
}) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {label && <span style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--text-secondary)" }}>{label}</span>}
      <select
        value={value}
        onChange={onChange}
        disabled={disabled}
        style={{
          padding: size === "sm" ? "5px 10px" : "9px 12px",
          border: "1px solid var(--border-strong)",
          borderRadius: "var(--radius-md)",
          background: disabled ? "var(--grey-100)" : "var(--white)",
          fontSize: "var(--text-base)",
          fontFamily: "inherit",
          color: "var(--ink-black)",
        }}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
