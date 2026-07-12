import { prisma } from "./prisma";
import { decodeRow } from "./decode";
import type {
  GraphNodeRecord,
  GraphEdgeRecord,
  CanonicalEntityRecord,
  CounterpartyEnrichmentRecord,
} from "./types";

export async function listGraphNodesForCase(caseId: string): Promise<GraphNodeRecord[]> {
  const rows = await prisma.network_graph_nodes.findMany({ where: { case_id: caseId } });
  return rows.map((r) => decodeRow("network_graph_nodes", r) as unknown as GraphNodeRecord);
}

export async function listGraphEdgesForCase(caseId: string): Promise<GraphEdgeRecord[]> {
  const rows = await prisma.network_graph_edges.findMany({ where: { case_id: caseId } });
  return rows.map((r) => decodeRow("network_graph_edges", r) as unknown as GraphEdgeRecord);
}

export async function getEntityDetail(
  canonicalEntityId: string
): Promise<{ entity: CanonicalEntityRecord; enrichment: CounterpartyEnrichmentRecord | null } | null> {
  const entity = await prisma.canonical_entities.findUnique({
    where: { canonical_entity_id: canonicalEntityId },
  });
  if (!entity) return null;
  const enrichment = await prisma.counterparty_enrichment.findUnique({
    where: { canonical_entity_id: canonicalEntityId },
  });
  return {
    entity: decodeRow("canonical_entities", entity) as unknown as CanonicalEntityRecord,
    enrichment: enrichment
      ? (decodeRow("counterparty_enrichment", enrichment) as unknown as CounterpartyEnrichmentRecord)
      : null,
  };
}
