import { prisma } from "./prisma";
import { decodeRow } from "./decode";
import type { CaseRecord, CustomerRecord, CaseQueueRow } from "./types";

// Our SQLite tables have no FK-declared relations (see backend/datastore/client.py —
// plain columns only), so Prisma can't auto-join. Data volumes here are small
// (a handful of demo cases), so plain multi-query joins in JS are the simplest
// correct approach rather than raw SQL.

export async function listCasesForQueue(): Promise<CaseQueueRow[]> {
  const cases = await prisma.cases.findMany({ orderBy: { case_due_date: "asc" } });
  const customerIds = [...new Set(cases.map((c) => c.customer_id).filter((v): v is string => !!v))];
  const caseIds = cases.map((c) => c.case_id);

  const [customers, summaries, recommendations] = await Promise.all([
    prisma.customers.findMany({ where: { customer_id: { in: customerIds } } }),
    prisma.case_network_summary.findMany({ where: { case_id: { in: caseIds } } }),
    prisma.ai_recommendations.findMany({ where: { case_id: { in: caseIds } } }),
  ]);
  const customerById = new Map(customers.map((c) => [c.customer_id, c]));
  const summaryByCase = new Map(summaries.map((s) => [s.case_id, s]));
  const recommendationByCase = new Map(recommendations.map((r) => [r.case_id, r]));

  return cases.map((c) => {
    const customer = customerById.get(c.customer_id!);
    const summary = summaryByCase.get(c.case_id);
    const recommendation = recommendationByCase.get(c.case_id);
    return {
      case: decodeRow("cases", c) as unknown as CaseRecord,
      customer: decodeRow("customers", customer!) as unknown as CustomerRecord,
      summary: summary
        ? { watchlist_hit_count: summary.watchlist_hit_count!, cross_case_link_count: summary.cross_case_link_count ?? 0 }
        : null,
      recommendation: recommendation
        ? { decision: recommendation.decision!, ai_risk_score: recommendation.ai_risk_score ?? 0 }
        : null,
    };
  });
}

export async function getCaseWithCustomer(
  caseId: string
): Promise<{ case: CaseRecord; customer: CustomerRecord } | null> {
  const c = await prisma.cases.findUnique({ where: { case_id: caseId } });
  if (!c) return null;
  const customer = await prisma.customers.findUnique({ where: { customer_id: c.customer_id! } });
  if (!customer) return null;
  return {
    case: decodeRow("cases", c) as unknown as CaseRecord,
    customer: decodeRow("customers", customer) as unknown as CustomerRecord,
  };
}

export async function listAlertsForCase(caseId: string) {
  const alerts = await prisma.alerts.findMany({ where: { case_id: caseId } });
  return alerts.map((a) => decodeRow("alerts", a));
}

export interface CaseSearchResult {
  case_id: string;
  case_reference: string;
  customer_name: string;
  case_status: string;
}

// Global nav search. Data volume here is a handful of demo cases (see the note
// atop this file), so a full scan + in-JS case-insensitive filter is simpler and
// just as correct as SQLite LIKE tricks — no need for a real search index.
export async function searchCases(query: string): Promise<CaseSearchResult[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];

  const cases = await prisma.cases.findMany();
  const customerIds = [...new Set(cases.map((c) => c.customer_id).filter((v): v is string => !!v))];
  const customers = await prisma.customers.findMany({ where: { customer_id: { in: customerIds } } });
  const customerById = new Map(customers.map((c) => [c.customer_id, c]));

  return cases
    .map((c) => ({
      case_id: c.case_id,
      case_reference: c.case_reference ?? c.case_id,
      customer_name: customerById.get(c.customer_id!)?.full_name ?? "Unknown customer",
      case_status: c.case_status ?? "",
    }))
    .filter(
      (r) =>
        r.case_id.toLowerCase().includes(q) ||
        r.case_reference.toLowerCase().includes(q) ||
        r.customer_name.toLowerCase().includes(q)
    )
    .slice(0, 8);
}
