"use client";

import { Fragment, useMemo, useState } from "react";
import Link from "next/link";
import { Tag } from "@/components/data-display/Tag";
import { Input } from "@/components/forms/Input";
import { Icon } from "@/components/core/Icon";
import type { TransactionRecord, CorrespondentTransactionRecord } from "@/lib/db/types";

function flagsFor(t: TransactionRecord): string[] {
  const flags: string[] = [];
  if (t.high_value_flag) flags.push("High Value");
  if (t.round_number_flag) flags.push("Round Number");
  if (t.high_risk_country_flag) flags.push("High-Risk Country");
  if (t.fatf_blacklist_country_flag) flags.push("FATF Blacklist Country");
  if (t.fatf_greylist_country_flag) flags.push("FATF Greylist Country");
  if (t.threshold_proximity_flag) flags.push("Near Reporting Threshold");
  if (t.cash_transaction_flag) flags.push("Cash Transaction");
  if (t.new_counterparty_flag) flags.push("New Counterparty");
  return flags;
}

const HEADERS = ["Date", "Counterparty", "Amount", "Currency", "Channel", "Type", "Flags", "Pattern"];

export function TransactionsView({
  caseId,
  transactions,
  correspondentByTxnId,
}: {
  caseId: string;
  transactions: TransactionRecord[];
  correspondentByTxnId: Record<string, CorrespondentTransactionRecord>;
}) {
  const [query, setQuery] = useState("");
  const [expandedTxnId, setExpandedTxnId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return transactions;
    return transactions.filter((t) => t.cpy_name.toLowerCase().includes(q) || flagsFor(t).some((f) => f.toLowerCase().includes(q)));
  }, [transactions, query]);

  return (
    <div style={{ padding: 28 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
        <div style={{ fontSize: "var(--text-xl)", fontWeight: 700 }}>Transactions</div>
        <div style={{ width: 300 }}>
          <Input
            placeholder="Filter by counterparty or flag"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            icon={<Icon name="search" size={14} color="var(--grey-placeholder)" />}
          />
        </div>
      </div>
      <div style={{ background: "#fff", border: "1px solid var(--border-default)", borderRadius: "var(--radius-lg)", overflow: "hidden" }}>
        <table style={{ fontSize: "var(--text-sm)", width: "100%" }}>
          <thead>
            <tr style={{ background: "var(--grey-50)" }}>
              {HEADERS.map((h) => (
                <th
                  key={h}
                  style={{ textAlign: "left", padding: "10px 14px", fontSize: 11, fontWeight: 700, color: "var(--text-secondary)", borderBottom: "1px solid var(--border-default)" }}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((t) => {
              const cellSty: React.CSSProperties = { padding: "10px 14px", borderBottom: "1px solid var(--border-default)" };
              const flags = flagsFor(t);
              const leg = t.has_correspondent_leg ? correspondentByTxnId[t.transaction_id] : undefined;
              const isExpanded = expandedTxnId === t.transaction_id;
              return (
                <Fragment key={t.transaction_id}>
                  <tr>
                    <td style={{ ...cellSty, fontVariantNumeric: "tabular-nums" }}>{t.transaction_date}</td>
                    <td style={{ ...cellSty, fontWeight: 600 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        {t.cpy_name}
                        {leg && (
                          <span
                            onClick={() => setExpandedTxnId(isExpanded ? null : t.transaction_id)}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              padding: "3px 8px",
                              fontSize: "var(--text-xs)",
                              fontWeight: 500,
                              borderRadius: "var(--radius-sm)",
                              background: "var(--brand-red-tint)",
                              color: "var(--brand-red)",
                              cursor: "pointer",
                            }}
                          >
                            True flow {isExpanded ? "▲" : "▼"}
                          </span>
                        )}
                      </div>
                    </td>
                    <td style={{ ...cellSty, fontVariantNumeric: "tabular-nums", fontWeight: 700 }}>${t.amount_usd.toLocaleString()}</td>
                    <td style={cellSty}>{t.transaction_currency}</td>
                    <td style={cellSty}>{t.transaction_channel}</td>
                    <td style={cellSty}>{t.transaction_type}</td>
                    <td style={cellSty}>
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                        {flags.map((f) => (
                          <Tag key={f}>{f}</Tag>
                        ))}
                      </div>
                    </td>
                    <td style={cellSty}>
                      {t.belongs_to_pattern ? (
                        <Link href={`/cases/${caseId}/patterns`} style={{ fontSize: 11, fontWeight: 700, color: "var(--brand-red)" }}>
                          Part of Pattern →
                        </Link>
                      ) : (
                        <span style={{ color: "var(--grey-placeholder)" }}>—</span>
                      )}
                    </td>
                  </tr>
                  {isExpanded && leg && (
                    <tr>
                      <td colSpan={HEADERS.length} style={{ padding: "10px 14px 14px 34px", borderBottom: "1px solid var(--border-default)", background: "var(--grey-50)" }}>
                        <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "var(--tracking-wide)", marginBottom: 6 }}>
                          True originator/beneficiary — revealed via correspondent banking, not visible on this transaction&apos;s own counterparty fields
                        </div>
                        <div style={{ fontSize: "var(--text-sm)", color: "var(--grey-700)" }}>
                          <strong>{leg.originator_name}</strong> ({leg.originator_bank_name ?? "—"}, {leg.originator_bank_country ?? "—"}) forwarded{" "}
                          <strong>${leg.amount_usd.toLocaleString()}</strong> to <strong>{leg.beneficiary_name}</strong> ({leg.beneficiary_bank_name ?? "—"},{" "}
                          {leg.beneficiary_bank_country ?? "—"}) on {leg.transaction_date}
                          {leg.swift_message_type ? ` via ${leg.swift_message_type}` : ""}.
                        </div>
                        {leg.transaction_narrative && (
                          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginTop: 4 }}>&ldquo;{leg.transaction_narrative}&rdquo;</div>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
