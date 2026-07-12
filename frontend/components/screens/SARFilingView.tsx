"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import Link from "next/link";
import { Card } from "@/components/data-display/Card";
import { Button } from "@/components/core/Button";
import { Dialog } from "@/components/feedback/Dialog";
import type { CaseRecord, CustomerRecord, SarFilingRecord } from "@/lib/db/types";

export function SARFilingView({
  caseId,
  caseRecord,
  customer,
  filing,
}: {
  caseId: string;
  caseRecord: CaseRecord;
  customer: CustomerRecord;
  filing: SarFilingRecord;
}) {
  const router = useRouter();
  const [narrative, setNarrative] = useState(filing.narrative);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(filing.filing_status === "Filed");

  async function submit() {
    setBusy(true);
    try {
      await fetch(`/api/cases/${caseId}/sar-filing`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ narrative, jurisdiction: filing.jurisdiction, regulator: filing.regulator }),
      });
      setConfirmOpen(false);
      setSubmitted(true);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ padding: 28, maxWidth: 820, display: "flex", flexDirection: "column", gap: 20 }}>
      <div>
        <div style={{ fontSize: "var(--text-2xl)", fontWeight: 700 }}>SAR Filing Review</div>
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          {`Case Reference ${caseRecord.case_id} · ${customer.full_name}`}
        </div>
      </div>

      {submitted && (
        <Card style={{ background: "var(--risk-dismiss-tint)", border: "1px solid var(--risk-dismiss-border)" }}>
          <div style={{ fontWeight: 700, color: "var(--risk-dismiss)" }}>Filed</div>
          <div style={{ fontSize: "var(--text-sm)", color: "var(--grey-700)" }}>
            This SAR has been submitted and recorded in the audit trail.
          </div>
        </Card>
      )}

      <Card>
        <div style={{ fontWeight: 700, marginBottom: 10 }}>Jurisdiction &amp; Regulator</div>
        <div style={{ display: "flex", gap: 24, fontSize: "var(--text-sm)" }}>
          <div>
            <div style={{ color: "var(--text-secondary)", fontSize: "var(--text-xs)", marginBottom: 4 }}>Jurisdiction</div>
            <div style={{ fontWeight: 600 }}>{filing.jurisdiction}</div>
          </div>
          <div>
            <div style={{ color: "var(--text-secondary)", fontSize: "var(--text-xs)", marginBottom: 4 }}>Regulator</div>
            <div style={{ fontWeight: 600 }}>{filing.regulator}</div>
          </div>
        </div>
      </Card>

      <Card>
        <div style={{ fontWeight: 700, marginBottom: 10 }}>Supporting Entities &amp; Transactions</div>
        <div style={{ fontSize: "var(--text-sm)", color: "var(--grey-700)" }}>
          {filing.supporting_canonical_entity_ids.length} entities, {filing.supporting_transaction_ids.length} transactions attached.
        </div>
      </Card>

      <Card>
        <div style={{ fontWeight: 700, marginBottom: 10 }}>Narrative (editable)</div>
        <textarea
          value={narrative}
          onChange={(e) => setNarrative(e.target.value)}
          disabled={submitted}
          style={{
            width: "100%",
            minHeight: 140,
            padding: 12,
            fontFamily: "inherit",
            fontSize: "var(--text-sm)",
            border: "1px solid var(--border-strong)",
            borderRadius: "var(--radius-md)",
            resize: "vertical",
          }}
        />
      </Card>

      <div style={{ display: "flex", justifyContent: "space-between" }}>
        <Link href={`/cases/${caseId}/ai`}>
          <Button variant="ghost">← Back to AI Insights</Button>
        </Link>
        <Button variant="danger" onClick={() => setConfirmOpen(true)} disabled={submitted}>
          {submitted ? "Filed" : "Submit Filing"}
        </Button>
      </div>

      <Dialog
        open={confirmOpen}
        title="Submit SAR Filing?"
        tone="danger"
        onClose={() => setConfirmOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={submit} disabled={busy}>
              Confirm &amp; Submit
            </Button>
          </>
        }
      >
        This is a regulatory filing action and cannot be undone. It will be permanently recorded in the audit trail. Confirm
        all supporting evidence has been reviewed.
      </Dialog>
    </div>
  );
}
