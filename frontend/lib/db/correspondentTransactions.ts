import { prisma } from "./prisma";
import { decodeRow } from "./decode";
import type { CorrespondentTransactionRecord } from "./types";

export async function listCorrespondentLegsForTransactionIds(
  ids: string[]
): Promise<CorrespondentTransactionRecord[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.correspondent_transactions.findMany({
    where: { source_transaction_id: { in: ids } },
  });
  return rows.map((r) => decodeRow("correspondent_transactions", r) as unknown as CorrespondentTransactionRecord);
}

export async function listCorrespondentLegsByIds(ids: string[]): Promise<CorrespondentTransactionRecord[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.correspondent_transactions.findMany({
    where: { correspondent_txn_id: { in: ids } },
  });
  return rows.map((r) => decodeRow("correspondent_transactions", r) as unknown as CorrespondentTransactionRecord);
}
