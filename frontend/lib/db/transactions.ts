import { prisma } from "./prisma";
import { decodeRow } from "./decode";
import type { TransactionRecord } from "./types";

export async function listTransactionsForCase(
  customerId: string,
  reviewPeriodStart: string,
  reviewPeriodEnd: string
): Promise<TransactionRecord[]> {
  const rows = await prisma.transactions.findMany({
    where: {
      customer_id: customerId,
      transaction_date: { gte: reviewPeriodStart, lte: reviewPeriodEnd },
    },
    orderBy: { transaction_date: "asc" },
  });
  return rows.map((r) => decodeRow("transactions", r) as unknown as TransactionRecord);
}

export async function listTransactionsByIds(ids: string[]): Promise<TransactionRecord[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.transactions.findMany({ where: { transaction_id: { in: ids } } });
  return rows.map((r) => decodeRow("transactions", r) as unknown as TransactionRecord);
}

export async function listTransactionsByCounterpartyName(
  cpyName: string
): Promise<TransactionRecord[]> {
  const rows = await prisma.transactions.findMany({
    where: { cpy_name: cpyName },
    orderBy: { transaction_date: "desc" },
    take: 5,
  });
  return rows.map((r) => decodeRow("transactions", r) as unknown as TransactionRecord);
}
