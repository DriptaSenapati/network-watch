"use client";

import { useRouter } from "next/navigation";
import { PatternCard } from "@/components/domain-graph/PatternCard";
import type { PatternRecord } from "@/lib/db/types";

const LABEL: Record<string, string> = {
  CIRCULAR_FLOW: "Circular Flow",
  STRUCTURING: "Structuring",
  PASS_THROUGH: "Pass-Through Layering",
  MULE_FAN_IN: "Mule Fan-In",
  CROSS_CASE: "Cross-Case Link",
};

export function PatternsView({
  caseId,
  patterns,
  nodeLabels,
}: {
  caseId: string;
  patterns: PatternRecord[];
  nodeLabels: Record<string, string>;
}) {
  const router = useRouter();
  const aiDetectedCount = patterns.filter((p) => p.detected_by === "AI").length;

  return (
    <div style={{ padding: 28, display: "flex", flexDirection: "column", gap: 16, maxWidth: 900 }}>
      <div style={{ fontSize: "var(--text-xl)", fontWeight: 700, marginBottom: 4 }}>Detected Patterns</div>
      <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)", marginBottom: 10 }}>
        {patterns.length === 0
          ? "No multi-transaction patterns identified in the review window."
          : `${patterns.length} multi-transaction pattern${patterns.length === 1 ? "" : "s"} identified across the review window.`}
        {aiDetectedCount > 0 &&
          ` (${aiDetectedCount} identified by the AI Risk Decision Engine, beyond the deterministic detectors.)`}
      </div>
      {patterns.map((p) => (
        <div key={p.pattern_id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <PatternCard
            type={p.pattern_type}
            label={LABEL[p.pattern_type] ?? p.pattern_type}
            roles={p.participant_node_ids.map((id) => nodeLabels[id] ?? id)}
            confirmedByAlert={p.dra_corroborated}
            detectedByAI={p.detected_by === "AI"}
            contribution={p.pattern_weight}
            onViewGraph={() => router.push(`/cases/${caseId}/network?pattern=${p.pattern_id}`)}
          />
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", padding: "0 4px" }}>{p.description}</div>
        </div>
      ))}
    </div>
  );
}
