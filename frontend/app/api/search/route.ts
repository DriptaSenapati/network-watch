import { NextResponse, type NextRequest } from "next/server";
import { searchCases } from "@/lib/db/cases";

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get("q") ?? "";
  const results = await searchCases(q);
  return NextResponse.json(results);
}
