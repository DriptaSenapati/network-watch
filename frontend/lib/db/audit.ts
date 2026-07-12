import { prisma } from "./prisma";
import { decodeRow } from "./decode";
import type { AuditTrailEntryRecord } from "./types";

export async function listAuditTrailForCase(caseId: string): Promise<AuditTrailEntryRecord[]> {
  const rows = await prisma.audit_trail.findMany({
    where: { case_id: caseId },
    orderBy: { timestamp: "desc" },
  });
  return rows.map((r) => decodeRow("audit_trail", r) as unknown as AuditTrailEntryRecord);
}

export function nextAuditId(): string {
  return `AUDIT-FE-${crypto.randomUUID()}`;
}

/**
 * Investigator-driven actions taken in the frontend (confirm/override/SAR submit)
 * are mechanical field updates, not pipeline computations — but they still append
 * to the same audit_trail table the backend writes to (see
 * backend/models/enrichment.py::AuditTrailEntry), so the log stays a single
 * complete record regardless of which side of the stack performed the action.
 */
export async function writeAuditEntry(
  caseId: string,
  nodeName: string,
  details: Record<string, unknown>
): Promise<void> {
  await prisma.audit_trail.create({
    data: {
      audit_id: nextAuditId(),
      case_id: caseId,
      node_name: nodeName,
      input_state_keys: JSON.stringify([]),
      output_state_keys: JSON.stringify([]),
      details: JSON.stringify(details),
      timestamp: new Date().toISOString(),
    },
  });
}
