"use client";

import { MouseEventHandler, ReactNode, useState } from "react";

/**
 * Square icon-only button for toolbars, table row actions, panel headers.
 */
export function IconButton({
  children,
  label,
  size = "md",
  active = false,
  onClick,
}: {
  children: ReactNode;
  label: string;
  size?: "sm" | "md" | "lg";
  active?: boolean;
  onClick?: MouseEventHandler<HTMLButtonElement>;
}) {
  const [hover, setHover] = useState(false);
  const dim = size === "sm" ? 28 : size === "lg" ? 40 : 32;
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        width: dim,
        height: dim,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: "var(--radius-md)",
        border: active ? "1px solid var(--border-strong)" : "1px solid transparent",
        background: active || hover ? "var(--grey-100)" : "transparent",
        color: "var(--ink-black)",
        cursor: "pointer",
        transition: "background var(--duration-fast) var(--ease-standard)",
      }}
    >
      {children}
    </button>
  );
}
