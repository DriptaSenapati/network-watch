import Image from "next/image";
import Link from "next/link";
import { GlobalSearchBar } from "@/components/layout/GlobalSearchBar";
import { Reveal } from "@/components/motion/Reveal";

/**
 * Persistent top nav bar — app icon + name on the left, global case search at
 * the right corner. Deliberately minimal: no other nav items live here (case
 * navigation happens via the tab bar inside a case, and the logo itself is the
 * way back to the case queue).
 */
export function TopNav() {
  return (
    <div style={{ background: "var(--surface-header)", borderBottom: "1px solid var(--border-default)", flexShrink: 0 }}>
      <div style={{ height: "var(--header-height)", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 20px" }}>
        <Reveal>
          <Link href="/queue" style={{ display: "flex", alignItems: "center", gap: 10, textDecoration: "none" }}>
            <Image src="/logo-mark.svg" alt="" width={28} height={28} priority />
            <span style={{ fontSize: "var(--text-lg)", fontWeight: 700, color: "var(--ink-black)", letterSpacing: "-0.01em" }}>Network Watch</span>
          </Link>
        </Reveal>
        <GlobalSearchBar />
      </div>
    </div>
  );
}
