"use client";

import { ReactNode } from "react";

/**
 * Modal dialog for high-consequence confirmations (overrides, SAR submission).
 * Weighty by design: dimmed overlay, explicit title/body, and clearly
 * separated primary/secondary actions — never a one-click dismissable toast.
 */
export function Dialog({
  open,
  title,
  children,
  footer,
  onClose,
  tone = "default",
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  tone?: "default" | "danger";
}) {
  if (!open) return null;
  const accent = tone === "danger" ? "var(--risk-sar)" : "var(--brand-red)";
  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "var(--surface-overlay)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
      }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 480,
          maxWidth: "92vw",
          background: "var(--white)",
          borderRadius: "var(--radius-lg)",
          boxShadow: "var(--shadow-lg)",
          borderTop: `4px solid ${accent}`,
        }}
      >
        <div style={{ padding: "20px 24px 12px" }}>
          <div style={{ fontSize: "var(--text-xl)", fontWeight: 700, color: "var(--ink-black)" }}>{title}</div>
        </div>
        <div style={{ padding: "0 24px 20px", fontSize: "var(--text-base)", color: "var(--grey-700)", lineHeight: "var(--leading-relaxed)" }}>
          {children}
        </div>
        <div style={{ padding: "16px 24px", borderTop: "1px solid var(--border-default)", display: "flex", justifyContent: "flex-end", gap: 10 }}>
          {footer}
        </div>
      </div>
    </div>
  );
}
