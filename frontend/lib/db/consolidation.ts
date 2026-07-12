import { listAuditTrailForCase } from "./audit";
import type { EntityConsolidationDetails } from "./types";

/**
 * Entity Consolidation results are not their own DB collection — they're read back
 * out of the `entity_consolidation` audit_trail entry's `details` (see
 * backend/pipeline_graph/audit_hook.py), the same "audit trail as the durable full-
 * detail record" pattern used for the case dossier and the AI decision output.
 *
 * audit_trail is append-only, so an entry written before this tab's fields
 * (field_reference/entities/variant_matches) existed will still be the "latest"
 * one for any case that hasn't been re-run since — treated the same as "never run"
 * rather than rendering a half-populated report, since the whole point of the tab
 * is the new detail.
 */
export async function getEntityConsolidationDetails(caseId: string): Promise<EntityConsolidationDetails | null> {
  const entries = await listAuditTrailForCase(caseId);
  const latest = entries.find((e) => e.node_name === "entity_consolidation");
  const details = latest?.details as unknown as EntityConsolidationDetails | undefined;
  if (!details || !details.field_reference || !details.entities) return null;
  return details;
}
