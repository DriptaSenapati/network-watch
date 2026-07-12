"use client";

import { ChangeEventHandler, ReactNode } from "react";

/**
 * Single-line text input. Used for search, filters, and forms throughout.
 */
export function Input({
  label,
  placeholder,
  value,
  onChange,
  error,
  icon,
  size = "md",
  disabled = false,
}: {
  label?: string;
  placeholder?: string;
  value?: string;
  onChange?: ChangeEventHandler<HTMLInputElement>;
  error?: string;
  icon?: ReactNode;
  size?: "sm" | "md";
  disabled?: boolean;
}) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {label && <span style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--text-secondary)" }}>{label}</span>}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: size === "sm" ? "5px 10px" : "9px 12px",
          border: `1px solid ${error ? "var(--risk-sar)" : "var(--border-strong)"}`,
          borderRadius: "var(--radius-md)",
          background: disabled ? "var(--grey-100)" : "var(--white)",
        }}
      >
        {icon}
        <input
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          onChange={onChange}
          style={{ border: "none", outline: "none", flex: 1, fontSize: "var(--text-base)", fontFamily: "inherit", background: "transparent", color: "var(--ink-black)" }}
        />
      </div>
      {error && <span style={{ fontSize: "var(--text-xs)", color: "var(--risk-sar)" }}>{error}</span>}
    </label>
  );
}
