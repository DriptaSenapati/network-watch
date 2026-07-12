"use client";

import { useRef, useState } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { Icon } from "@/components/core/Icon";

/**
 * Global case search, living under the top nav bar on every route. Submitting
 * (typing, debounced) always routes to /queue?q=... — the queue page reads
 * that query param server-side to filter the case list — so search works from
 * anywhere in the app, not just while already on the queue.
 */
export function GlobalSearchBar() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const onQueue = pathname === "/queue";
  const [value, setValue] = useState(onQueue ? searchParams.get("q") ?? "" : "");
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset the visible query when the route itself changes (navigating away from
  // /queue should clear the box) — adjusted during render, per React's guidance,
  // rather than in an effect, so it never triggers an extra post-paint render.
  const [prevPathname, setPrevPathname] = useState(pathname);
  if (pathname !== prevPathname) {
    setPrevPathname(pathname);
    setValue(onQueue ? searchParams.get("q") ?? "" : "");
  }

  function navigate(q: string) {
    const query = q.trim();
    const href = query ? `/queue?q=${encodeURIComponent(query)}` : "/queue";
    if (onQueue) router.replace(href, { scroll: false });
    else router.push(href);
  }

  function onChange(next: string) {
    setValue(next);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => navigate(next), 300);
  }

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        width: 360,
        padding: "7px 12px",
        border: "1px solid var(--border-strong)",
        borderRadius: "var(--radius-md)",
        background: "var(--grey-50)",
      }}
    >
      <Icon name="search" size={14} color="var(--grey-placeholder)" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            if (debounceRef.current) clearTimeout(debounceRef.current);
            navigate(value);
          }
        }}
        placeholder="Search by case ID or customer name…"
        style={{ border: "none", outline: "none", flex: 1, fontSize: "var(--text-sm)", fontFamily: "inherit", background: "transparent", color: "var(--ink-black)" }}
      />
    </div>
  );
}
