"use client";

import { useRouter, usePathname } from "next/navigation";
import { Tabs, type TabItem } from "@/components/navigation/Tabs";

export function CaseTabsNav({ caseId, patternCount }: { caseId: string; patternCount: number }) {
  const router = useRouter();
  const pathname = usePathname();
  const active = pathname?.split("/")[3] ?? "overview";

  const items: TabItem[] = [
    { label: "Overview", value: "overview" },
    { label: "Entity Consolidation", value: "consolidation" },
    { label: "Network", value: "network" },
    { label: "Patterns", value: "patterns", badge: patternCount || undefined },
    { label: "Score Breakdown", value: "score" },
    { label: "AI Insights", value: "ai" },
    { label: "SAR Filing", value: "sar-filing" },
    { label: "Transactions", value: "transactions" },
    { label: "Audit Trail", value: "audit" },
  ];

  return <Tabs items={items} active={active} onChange={(value) => router.push(`/cases/${caseId}/${value}`)} />;
}
