"use client";

import { CSSProperties, MouseEventHandler, ReactNode, useState } from "react";

const SIZE_PAD = { sm: "6px 12px", md: "9px 16px", lg: "11px 20px" };
const SIZE_FONT = { sm: "var(--text-sm)", md: "var(--text-base)", lg: "var(--text-md)" };

type Variant = "primary" | "secondary" | "ghost" | "danger";

function variantStyle(variant: Variant, disabled: boolean): CSSProperties {
  if (disabled) {
    return {
      background: variant === "primary" ? "var(--grey-300)" : "transparent",
      color: "var(--grey-placeholder)",
      border: variant === "secondary" ? "1px solid var(--grey-200)" : "1px solid transparent",
    };
  }
  switch (variant) {
    case "primary":
      return { background: "var(--action-primary)", color: "var(--action-primary-text)", border: "1px solid transparent" };
    case "secondary":
      return { background: "var(--white)", color: "var(--ink-black)", border: "1px solid var(--border-strong)" };
    case "ghost":
      return { background: "transparent", color: "var(--ink-black)", border: "1px solid transparent" };
    case "danger":
      return { background: "var(--risk-sar)", color: "#fff", border: "1px solid transparent" };
  }
}

const HOVER_BG: Record<Variant, string> = {
  primary: "var(--action-primary-hover)",
  secondary: "var(--grey-50)",
  ghost: "var(--grey-100)",
  danger: "#8f0e15",
};

/**
 * Primary UI action button. Variants map to importance, not risk —
 * use `danger` only for destructive/irreversible actions (e.g. SAR submit),
 * never as a generic risk-severity indicator.
 */
export function Button({
  children,
  variant = "primary",
  size = "md",
  disabled = false,
  fullWidth = false,
  icon = null,
  onClick,
  type = "button",
}: {
  children: ReactNode;
  variant?: Variant;
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  fullWidth?: boolean;
  icon?: ReactNode;
  onClick?: MouseEventHandler<HTMLButtonElement>;
  type?: "button" | "submit";
}) {
  const [hover, setHover] = useState(false);
  const vs = variantStyle(variant, disabled);
  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        width: fullWidth ? "100%" : "auto",
        padding: SIZE_PAD[size],
        fontSize: SIZE_FONT[size],
        fontWeight: 600,
        borderRadius: "var(--radius-md)",
        cursor: disabled ? "not-allowed" : "pointer",
        transition: "background var(--duration-fast) var(--ease-standard), border-color var(--duration-fast) var(--ease-standard)",
        ...vs,
        background: !disabled && hover ? HOVER_BG[variant] : vs.background,
      }}
    >
      {icon}
      {children}
    </button>
  );
}
