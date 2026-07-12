"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/core/Icon";
import type { CaseSearchResult } from "@/lib/db/cases";

/**
 * Global case search — lives at the top-right corner of the nav bar on every
 * route. Typing (debounced) queries /api/search and shows matching cases as a
 * dropdown menu directly underneath the box; clicking (or pressing Enter for
 * the top hit) routes straight to that case's overview, from anywhere in the app.
 */
export function GlobalSearchBar() {
  const router = useRouter();
  const containerRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [value, setValue] = useState("");
  const [results, setResults] = useState<CaseSearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, []);

  function runSearch(q: string) {
    const query = q.trim();
    if (!query) {
      setResults([]);
      setOpen(false);
      return;
    }
    setLoading(true);
    fetch(`/api/search?q=${encodeURIComponent(query)}`)
      .then((res) => (res.ok ? res.json() : []))
      .then((data: CaseSearchResult[]) => {
        setResults(data);
        setOpen(true);
      })
      .catch(() => setResults([]))
      .finally(() => setLoading(false));
  }

  function onChange(next: string) {
    setValue(next);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => runSearch(next), 250);
  }

  function goToCase(caseId: string) {
    setOpen(false);
    setValue("");
    setResults([]);
    router.push(`/cases/${caseId}/overview`);
  }

  return (
    <div ref={containerRef} style={{ position: "relative", width: 300 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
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
          onFocus={() => value.trim() && setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && results.length > 0) {
              e.preventDefault();
              goToCase(results[0].case_id);
            } else if (e.key === "Escape") {
              setOpen(false);
            }
          }}
          placeholder="Search by case ID or customer name…"
          style={{
            border: "none",
            outline: "none",
            flex: 1,
            fontSize: "var(--text-sm)",
            fontFamily: "inherit",
            background: "transparent",
            color: "var(--ink-black)",
          }}
        />
      </div>

      {open && value.trim() && (
        <div
          style={{
            position: "absolute",
            top: "calc(100% + 6px)",
            right: 0,
            width: 340,
            background: "var(--white)",
            border: "1px solid var(--border-default)",
            borderRadius: "var(--radius-md)",
            boxShadow: "var(--shadow-lg)",
            overflow: "hidden",
            zIndex: 50,
          }}
        >
          {loading ? (
            <div style={{ padding: "12px 14px", fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>Searching…</div>
          ) : results.length === 0 ? (
            <div style={{ padding: "12px 14px", fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
              No cases match &ldquo;{value.trim()}&rdquo;.
            </div>
          ) : (
            results.map((r, i) => (
              <button
                key={r.case_id}
                onClick={() => goToCase(r.case_id)}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "flex-start",
                  gap: 2,
                  width: "100%",
                  padding: "10px 14px",
                  border: "none",
                  borderBottom: i === results.length - 1 ? "none" : "1px solid var(--border-default)",
                  background: "transparent",
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span style={{ fontSize: "var(--text-sm)", fontWeight: 700, color: "var(--brand-red)" }}>{r.case_id}</span>
                <span style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
                  {r.customer_name} · {r.case_status}
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
