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
        ? { composite_score: summary.composite_score!, band: summary.band! }
        : null,
      recommendation: recommendation ? { decision: recommendation.decision! } : null,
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
