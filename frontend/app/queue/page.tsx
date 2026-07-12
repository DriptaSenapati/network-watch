import { listCasesForQueue } from "@/lib/db/cases";
import { CaseQueueView } from "@/components/screens/CaseQueueView";

export default async function CaseQueuePage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { q } = await searchParams;
  const rows = await listCasesForQueue();
  return <CaseQueueView rows={rows} initialQuery={q ?? ""} />;
}
