"use client";

import { useEffect, useRef, useState } from "react";
import { gsap } from "gsap";

const BAND_COLOR: Record<string, string> = {
  high: "var(--risk-sar)",
  SAR: "var(--risk-sar)",
  medium: "var(--risk-edd)",
  EDD: "var(--risk-edd)",
  low: "var(--risk-dismiss)",
  Dismiss: "var(--risk-dismiss)",
};

/**
 * Large radial score gauge (0-100) — the headline "3-second triage" element
 * shown at the top of every case header. Color follows the risk band, never brand red.
 * The arc fills and the number counts up on mount/score-change — a single settle-in
 * animation, not a looping effect.
 */
export function ScoreGauge({
  score,
  band = "high",
  size = 140,
  label = "Composite Score",
}: {
  score: number;
  band?: string;
  size?: number;
  label?: string;
}) {
  const r = (size - 16) / 2;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(100, score)) / 100;
  const color = BAND_COLOR[band] ?? BAND_COLOR.high;
  const circleRef = useRef<SVGCircleElement>(null);
  const [displayScore, setDisplayScore] = useState(0);

  useEffect(() => {
    const counter = { val: 0 };
    const tween = gsap.to(counter, {
      val: score,
      duration: 0.9,
      ease: "power2.out",
      onUpdate: () => setDisplayScore(counter.val),
    });
    if (circleRef.current) {
      gsap.fromTo(
        circleRef.current,
        { strokeDashoffset: c },
        { strokeDashoffset: c - c * pct, duration: 0.9, ease: "power2.out" }
      );
    }
    return () => {
      tween.kill();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [score, band, size]);

  return (
    <div style={{ display: "inline-flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--grey-200)" strokeWidth="10" />
        <circle
          ref={circleRef}
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="10"
          strokeDasharray={c}
          strokeDashoffset={c}
          strokeLinecap="round"
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
        <text
          x="50%"
          y="46%"
          textAnchor="middle"
          fontSize={size * 0.26}
          fontWeight="700"
          fill="var(--ink-black)"
          style={{ fontVariantNumeric: "tabular-nums" }}
        >
          {Math.round(displayScore)}
        </text>
        <text x="50%" y="64%" textAnchor="middle" fontSize={size * 0.09} fontWeight="600" fill="var(--text-secondary)" letterSpacing="1">
          / 100
        </text>
      </svg>
      <div style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--text-secondary)", textAlign: "center" }}>{label}</div>
    </div>
  );
}
