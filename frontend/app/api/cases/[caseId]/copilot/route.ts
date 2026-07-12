import { NextResponse } from "next/server";
import { askCopilot } from "@/lib/backend";

export async function POST(request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const body = await request.json().catch(() => ({}));
  const question = typeof body.question === "string" ? body.question : "";
  if (!question.trim()) {
    return NextResponse.json({ error: "question is required" }, { status: 400 });
  }
  try {
    const result = await askCopilot(caseId, question);
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 502 });
  }
}
