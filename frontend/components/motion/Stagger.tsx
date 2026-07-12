"use client";

import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { gsap } from "gsap";

/**
 * Fades/rises its direct children in with a short stagger on mount — for card
 * grids and lists where a simultaneous pop-in reads as flat. Subtle by design:
 * short travel distance, quick per-item duration, a small stagger gap.
 */
export function Stagger({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current) return;
    const items = Array.from(ref.current.children);
    if (items.length === 0) return;
    gsap.fromTo(items, { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: 0.4, ease: "power2.out", stagger: 0.06 });
  }, []);

  return (
    <div ref={ref} style={style}>
      {children}
    </div>
  );
}
