import { getCaseWithCustomer } from "@/lib/db/cases";
import { listTransactionsForCase } from "@/lib/db/transactions";
import { listCorrespondentLegsForTransactionIds } from "@/lib/db/correspondentTransactions";
import { TransactionsView } from "@/components/screens/TransactionsView";

export default async function TransactionsPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const result = await getCaseWithCustomer(caseId);
  if (!result) return null;
  const transactions = await listTransactionsForCase(result.case.customer_id, result.case.review_period_start, result.case.review_period_end);

  const flaggedIds = transactions.filter((t) => t.has_correspondent_leg).map((t) => t.transaction_id);
  const correspondentLegs = await listCorrespondentLegsForTransactionIds(flaggedIds);
  const correspondentByTxnId = Object.fromEntries(correspondentLegs.map((l) => [l.source_transaction_id, l]));

  return <TransactionsView caseId={caseId} transactions={transactions} correspondentByTxnId={correspondentByTxnId} />;
}
