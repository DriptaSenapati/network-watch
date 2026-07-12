import { listAuditTrailForCase } from "./audit";
import type { CaseDossier } from "./types";

/**
 * CaseDossier is not its own DB collection — it's assembled fresh on every
 * pipeline run by network_intelligence_assembly and never persisted directly.
 * Its full JSON is written into that node's audit_trail entry (`details.dossier`),
 * which doubles as the durable "what exactly was shown to the AI Risk Decision
 * Engine" record — this reads it back from there rather than re-deriving an
 * equivalent structure client-side.
 */
export async function getCaseDossier(caseId: string): Promise<CaseDossier | null> {
  const entries = await listAuditTrailForCase(caseId);
  const latest = entries.find((e) => e.node_name === "network_intelligence_assembly");
  const dossier = latest?.details?.dossier;
  return (dossier as CaseDossier | undefined) ?? null;
}
