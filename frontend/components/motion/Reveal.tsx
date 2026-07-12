"use client";

import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { gsap } from "gsap";

/**
 * Single-element fade + rise on mount — for a headline, a gauge, a nav mark;
 * anything that should settle in once rather than snap into place.
 */
export function Reveal({ children, delay = 0, style }: { children: ReactNode; delay?: number; style?: CSSProperties }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current) return;
    gsap.fromTo(ref.current, { opacity: 0, y: 10 }, { opacity: 1, y: 0, duration: 0.36, delay, ease: "power2.out" });
  }, [delay]);

  return (
    <div ref={ref} style={style}>
      {children}
    </div>
  );
}
