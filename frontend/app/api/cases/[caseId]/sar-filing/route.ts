import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { writeAuditEntry } from "@/lib/db/audit";

/**
 * "Submit Filing" (design/stitch_prompt.md screen 7). The backend's ai_recommendation
 * module already drafts a sar_filings row (filing_status="Draft") with an AI-generated
 * narrative when a case lands SAR — this endpoint reviews/edits that draft and marks it
 * Filed, mirroring exactly what a human investigator does on this screen. It does not
 * create a filing from scratch; a case with no draft (e.g. overridden to SAR without a
 * backend-run) returns 404 rather than fabricating a filing.
 */
export async function POST(request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const body = await request.json().catch(() => ({}));
  const { narrative, jurisdiction, regulator } = body as {
    narrative?: string;
    jurisdiction?: string;
    regulator?: string;
  };

  const filing = await prisma.sar_filings.findFirst({ where: { case_id: caseId } });
  if (!filing) {
    return NextResponse.json({ error: `No draft SAR filing exists for case: ${caseId}` }, { status: 404 });
  }

  await prisma.sar_filings.update({
    where: { sar_filing_id: filing.sar_filing_id },
    data: {
      filing_status: "Filed",
      ...(narrative ? { narrative } : {}),
      ...(jurisdiction ? { jurisdiction } : {}),
      ...(regulator ? { regulator } : {}),
    },
  });

  await prisma.cases.update({
    where: { case_id: caseId },
    data: {
      case_status: "Closed",
      case_disposition: "SAR Filed",
      case_close_date: new Date().toISOString().slice(0, 10),
      last_updated_at: new Date().toISOString(),
    },
  });

  await writeAuditEntry(caseId, "investigator_sar_filing", {
    action: "sar_filing_submitted",
    sar_filing_id: filing.sar_filing_id,
  });

  return NextResponse.json({ ok: true, sar_filing_id: filing.sar_filing_id });
}
