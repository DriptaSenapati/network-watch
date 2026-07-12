import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { writeAuditEntry } from "@/lib/db/audit";

/**
 * "Confirm Recommendation" / lightweight EDD-Dismiss confirmation (design/stitch_prompt.md
 * User Flow, points 4-5). By the time a case reaches this action the backend pipeline has
 * already set cases.investigator_decision/case_status to match the AI recommendation (see
 * backend/modules/ai_recommendation) — this endpoint records the investigator's explicit
 * confirmation and optional justification in the audit trail; it's a log-append, not a
 * scoring decision, which is why it writes directly via Prisma rather than proxying to
 * FastAPI (see frontend/README.md's architecture note).
 */
export async function POST(request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const body = await request.json().catch(() => ({}));
  const justification = typeof body.justification === "string" ? body.justification : undefined;

  const existing = await prisma.cases.findUnique({ where: { case_id: caseId } });
  if (!existing) {
    return NextResponse.json({ error: `Case not found: ${caseId}` }, { status: 404 });
  }

  if (justification) {
    await prisma.cases.update({
      where: { case_id: caseId },
      data: { case_disposition: justification, last_updated_at: new Date().toISOString() },
    });
  }

  await writeAuditEntry(caseId, "investigator_confirm", {
    action: "confirm",
    decision: existing.investigator_decision,
    justification: justification ?? null,
  });

  return NextResponse.json({ ok: true, decision: existing.investigator_decision });
}
