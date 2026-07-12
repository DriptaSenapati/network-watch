import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { writeAuditEntry } from "@/lib/db/audit";

const VALID_DECISIONS = new Set(["SAR", "EDD", "Dismiss"]);

/**
 * "Override Decision" (design/stitch_prompt.md User Flow, point 4). Overriding the AI's
 * decision and its reason must land in the permanent audit trail — that's the entire
 * point of the action, not a side effect. Overriding *to* SAR when the pipeline itself
 * did not produce a SAR draft leaves no sar_filings row to submit; the SAR Filing screen
 * handles that (known) edge case by showing "no draft filing exists" rather than crashing.
 */
export async function POST(request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const body = await request.json().catch(() => ({}));
  const { reasonCode, justification, newDecision } = body as {
    reasonCode?: string;
    justification?: string;
    newDecision?: string;
  };

  if (!reasonCode || !justification || !newDecision || !VALID_DECISIONS.has(newDecision)) {
    return NextResponse.json(
      { error: "reasonCode, justification, and a valid newDecision (SAR/EDD/Dismiss) are required" },
      { status: 400 }
    );
  }

  const existing = await prisma.cases.findUnique({ where: { case_id: caseId } });
  if (!existing) {
    return NextResponse.json({ error: `Case not found: ${caseId}` }, { status: 404 });
  }

  const previousDecision = existing.investigator_decision;
  await prisma.cases.update({
    where: { case_id: caseId },
    data: {
      investigator_decision: newDecision,
      case_disposition: `Overridden: ${reasonCode} — ${justification}`,
      last_updated_at: new Date().toISOString(),
    },
  });

  await writeAuditEntry(caseId, "investigator_override", {
    action: "override",
    from: previousDecision,
    to: newDecision,
    reason_code: reasonCode,
    justification,
  });

  return NextResponse.json({ ok: true, from: previousDecision, to: newDecision });
}
