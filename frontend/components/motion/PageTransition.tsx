"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { gsap } from "gsap";

/**
 * App-wide route entrance — a short, subtle fade + rise on every navigation.
 * Wired once in the root layout so every page gets it without each screen
 * having to opt in. Kept quick and understated (per the app's own
 * --duration-base/--ease-standard motion philosophy) — this is a settle-in,
 * not a page-wipe effect.
 */
export function PageTransition({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const pathname = usePathname();

  useEffect(() => {
    if (!ref.current) return;
    gsap.fromTo(ref.current, { opacity: 0, y: 8 }, { opacity: 1, y: 0, duration: 0.32, ease: "power2.out" });
  }, [pathname]);

  return (
    <div ref={ref} style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
      {children}
    </div>
  );
}
