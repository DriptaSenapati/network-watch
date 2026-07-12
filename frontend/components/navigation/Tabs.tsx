"use client";

import { useEffect, useRef } from "react";
import { gsap } from "gsap";

export interface TabItem {
  label: string;
  value: string;
  badge?: number;
}

/**
 * Horizontal tab bar — used for the case Investigation Hub
 * (Overview | Network | Patterns | Score Breakdown | AI Insights | SAR Filing | Transactions | Audit Trail).
 * Non-sequential: any tab is reachable directly, no wizard/step gating. The
 * active-tab underline slides between tabs instead of snapping — a single
 * measured GSAP tween, not a per-button CSS animation.
 */
export function Tabs({
  items,
  active,
  onChange,
}: {
  items: TabItem[];
  active: string;
  onChange: (value: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const indicatorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    const indicator = indicatorRef.current;
    const btn = buttonRefs.current[active];
    if (!container || !indicator || !btn) return;
    const containerRect = container.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    gsap.to(indicator, {
      left: btnRect.left - containerRect.left,
      width: btnRect.width,
      duration: 0.28,
      ease: "power2.out",
    });
  }, [active, items]);

  return (
    <div ref={containerRef} style={{ display: "flex", gap: 4, borderBottom: "1px solid var(--border-default)", position: "relative" }}>
      {items.map((item) => {
        const isActive = item.value === active;
        return (
          <button
            key={item.value}
            ref={(el) => {
              buttonRefs.current[item.value] = el;
            }}
            onClick={() => onChange(item.value)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "10px 14px",
              background: "transparent",
              border: "none",
              borderBottom: "2px solid transparent",
              marginBottom: -1,
              color: isActive ? "var(--ink-black)" : "var(--text-secondary)",
              fontWeight: isActive ? 600 : 500,
              fontSize: "var(--text-base)",
              cursor: "pointer",
              transition: "color var(--duration-fast) var(--ease-standard)",
            }}
          >
            {item.label}
            {item.badge != null && (
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  padding: "1px 6px",
                  borderRadius: "var(--radius-pill)",
                  background: isActive ? "var(--brand-red-tint)" : "var(--grey-100)",
                  color: isActive ? "var(--brand-red)" : "var(--text-secondary)",
                  transition: "background var(--duration-fast) var(--ease-standard), color var(--duration-fast) var(--ease-standard)",
                }}
              >
                {item.badge}
              </span>
            )}
          </button>
        );
      })}
      <div ref={indicatorRef} style={{ position: "absolute", bottom: -1, height: 2, background: "var(--brand-red)", left: 0, width: 0 }} />
    </div>
  );
}
