import { listGraphNodesForCase, listGraphEdgesForCase, getEntityDetail } from "@/lib/db/network";
import { listTransactionsByCounterpartyName, listTransactionsByIds } from "@/lib/db/transactions";
import { listCorrespondentLegsByIds } from "@/lib/db/correspondentTransactions";
import { listPatternsForCase } from "@/lib/db/patterns";
import { getCaseNetworkSummary } from "@/lib/db/scoring";
import { getCaseWithCustomer } from "@/lib/db/cases";
import { NetworkGraphView, type NodeDetail } from "@/components/screens/NetworkGraphView";
import type { EntityScoreBreakdown } from "@/lib/db/types";

export default async function NetworkGraphPage({
  params,
  searchParams,
}: {
  params: Promise<{ caseId: string }>;
  searchParams: Promise<{ pattern?: string }>;
}) {
  const { caseId } = await params;
  const { pattern } = await searchParams;
  const [nodes, edges, patterns, summary, caseWithCustomer] = await Promise.all([
    listGraphNodesForCase(caseId),
    listGraphEdgesForCase(caseId),
    listPatternsForCase(caseId),
    getCaseNetworkSummary(caseId),
    getCaseWithCustomer(caseId),
  ]);

  const detailEntries = await Promise.all(
    nodes
      .filter((n) => n.canonical_entity_id && !n.is_supernode)
      .map(async (n): Promise<[string, NodeDetail] | null> => {
        const detail = await getEntityDetail(n.canonical_entity_id!);
        if (!detail) return null;
        const transactions = await listTransactionsByCounterpartyName(n.label);
        return [n.node_id, { entity: detail.entity, enrichment: detail.enrichment, transactions }];
      })
  );
  const detailsByNodeId = Object.fromEntries(detailEntries.filter((e): e is [string, NodeDetail] => e !== null));

  const allEdgeTxnIds = Array.from(new Set(edges.flatMap((e) => e.transaction_ids)));
  const edgeTransactions = await listTransactionsByIds(allEdgeTxnIds);
  const transactionsById = Object.fromEntries(edgeTransactions.map((t) => [t.transaction_id, t]));

  const allCorrespondentTxnIds = Array.from(new Set(edges.flatMap((e) => e.correspondent_txn_ids)));
  const correspondentLegs = await listCorrespondentLegsByIds(allCorrespondentTxnIds);
  const correspondentByTxnId = Object.fromEntries(correspondentLegs.map((l) => [l.correspondent_txn_id, l]));

  const entityBreakdownByKey: Record<string, EntityScoreBreakdown> = {};
  for (const eb of summary?.score_breakdown.entity_breakdowns ?? []) {
    entityBreakdownByKey[eb.canonical_entity_id] = eb;
  }

  return (
    <NetworkGraphView
      nodes={nodes}
      edges={edges}
      patterns={patterns}
      detailsByNodeId={detailsByNodeId}
      transactionsById={transactionsById}
      correspondentByTxnId={correspondentByTxnId}
      entityBreakdownByKey={entityBreakdownByKey}
      subjectCustomerType={caseWithCustomer?.customer.customer_type ?? "Corporate"}
      initialPatternId={pattern}
    />
  );
}
