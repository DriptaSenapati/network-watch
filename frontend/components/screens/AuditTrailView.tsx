"use client";

import { useState, type ComponentProps } from "react";
import { Card } from "@/components/data-display/Card";
import { Tag } from "@/components/data-display/Tag";
import { Icon } from "@/components/core/Icon";
import { formatDateTime } from "@/lib/date";
import { humanize } from "@/lib/scoreNarrative";
import type { AuditTrailEntryRecord } from "@/lib/db/types";

type IconName = ComponentProps<typeof Icon>["name"];

const NODE_META: Record<string, { label: string; icon: IconName }> = {
  case_ingestion: { label: "Case Ingestion", icon: "inbox" },
  entity_consolidation: { label: "Entity Consolidation", icon: "users" },
  counterparty_enrichment: { label: "Counterparty Enrichment", icon: "shield-alert" },
  pattern_detection: { label: "Pattern Detection", icon: "git-branch" },
  network_construction: { label: "Network Construction", icon: "share-2" },
  risk_scoring: { label: "Risk Scoring", icon: "bar-chart-2" },
  ai_recommendation: { label: "AI Insights", icon: "sparkles" },
  sar_filing: { label: "SAR Filing", icon: "file-text" },
};

interface Run {
  runId: string;
  startedAt: string;
  entries: AuditTrailEntryRecord[];
}

// case_ingestion always starts a run (it's the graph's single entry point) — group
// consecutive entries into runs on that boundary rather than guessing from timestamps.
function groupIntoRuns(entries: AuditTrailEntryRecord[]): Run[] {
  const sorted = [...entries].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const runs: Run[] = [];
  for (const e of sorted) {
    if (e.node_name === "case_ingestion" || runs.length === 0) {
      runs.push({ runId: e.audit_id, startedAt: e.timestamp, entries: [e] });
    } else {
      runs[runs.length - 1].entries.push(e);
    }
  }
  return runs.reverse();
}

function formatDetailValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (Array.isArray(value)) return value.length ? value.map((v) => humanize(String(v))).join(", ") : "none";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(2);
  return String(value);
}

function NodeStep({ entry, isLast }: { entry: AuditTrailEntryRecord; isLast: boolean }) {
  const meta = NODE_META[entry.node_name] ?? { label: humanize(entry.node_name), icon: "info" as IconName };
  const detailEntries = Object.entries(entry.details ?? {});

  return (
    <div style={{ display: "flex", gap: 14 }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", flexShrink: 0 }}>
        <div
          style={{
            width: 32,
            height: 32,
            borderRadius: "50%",
            background: "var(--brand-red-tint)",
            border: "1px solid var(--brand-red)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <Icon name={meta.icon} size={15} color="var(--brand-red)" />
        </div>
        {!isLast && <div style={{ width: 1, flex: 1, background: "var(--border-default)", marginTop: 2 }} />}
      </div>
      <div style={{ paddingBottom: isLast ? 0 : 18, flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 6, flexWrap: "wrap" }}>
          <span style={{ fontSize: "var(--text-sm)", fontWeight: 700 }}>{meta.label}</span>
          <span style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", fontVariantNumeric: "tabular-nums" }}>
            {formatDateTime(entry.timestamp)}
          </span>
        </div>
        {detailEntries.length === 0 ? (
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>No output recorded for this step.</div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", gap: "6px 16px", marginBottom: 8 }}>
            {detailEntries.map(([k, v]) => (
              <div key={k}>
                <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "var(--tracking-wide)" }}>
                  {humanize(k)}
                </div>
                <div style={{ fontSize: "var(--text-sm)", fontWeight: 600, color: "var(--ink-black)" }}>{formatDetailValue(v)}</div>
              </div>
            ))}
          </div>
        )}
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
          {entry.output_state_keys.map((k) => (
            <Tag key={k}>{k}</Tag>
          ))}
        </div>
      </div>
    </div>
  );
}

function RunAccordion({ run, defaultOpen }: { run: Run; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const lastNode = run.entries[run.entries.length - 1];
  const scoringEntry = run.entries.find((e) => e.node_name === "risk_scoring");
  const band = scoringEntry?.details?.band as string | undefined;

  return (
    <Card>
      <div onClick={() => setOpen((v) => !v)} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <Icon name={open ? "chevron-down" : "chevron-right"} size={16} color="var(--text-secondary)" />
          <span style={{ fontSize: "var(--text-base)", fontWeight: 700 }}>Pipeline Run — {formatDateTime(run.startedAt)}</span>
          {band && <Tag tone="brand">{band}</Tag>}
        </div>
        <span style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
          {run.entries.length} step{run.entries.length === 1 ? "" : "s"} · ended {NODE_META[lastNode.node_name]?.label ?? lastNode.node_name}
        </span>
      </div>
      {open && (
        <div style={{ marginTop: 18 }}>
          {run.entries.map((e, i) => (
            <NodeStep key={e.audit_id} entry={e} isLast={i === run.entries.length - 1} />
          ))}
        </div>
      )}
    </Card>
  );
}

export function AuditTrailView({ entries }: { entries: AuditTrailEntryRecord[] }) {
  const runs = groupIntoRuns(entries);

  return (
    <div style={{ padding: 28, maxWidth: 900, display: "flex", flexDirection: "column", gap: 16 }}>
      <div>
        <div style={{ fontSize: "var(--text-xl)", fontWeight: 700, marginBottom: 4 }}>Audit Trail</div>
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          Every pipeline run, node by node, with the real output each step produced — not just that it ran.
        </div>
      </div>
      {runs.length === 0 && (
        <Card>
          <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>No pipeline runs recorded yet for this case.</div>
        </Card>
      )}
      {runs.map((run, i) => (
        <RunAccordion key={run.runId} run={run} defaultOpen={i === 0} />
      ))}
    </div>
  );
}
