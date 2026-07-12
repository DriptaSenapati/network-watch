"use client";

import { ReactNode, useState } from "react";
import { Card } from "@/components/data-display/Card";
import { Badge } from "@/components/data-display/Badge";
import { Icon } from "@/components/core/Icon";
import { formatDate } from "@/lib/date";
import type { CanonicalEntityRecord, EntityConsolidationDetails, VariantMatchExplanation } from "@/lib/db/types";

// Same "this is a calculation callout, not a risk signal" visual language as the
// Score Breakdown tab — a dedicated slate-blue accent, never the risk palette
// (sar/edd/dismiss/sanctions) or brand-red (reserved for chrome/actions).
const ACCENT = "#33547A";
const ACCENT_TINT = "#EAF0F6";

const PARTY_TYPE_LABEL: Record<string, string> = {
  INDIVIDUAL: "Individual",
  CORPORATE: "Corporate",
  BANK: "Bank",
  UNKNOWN: "Unknown",
  INTERNAL_CUSTOMER: "HSBC Customer",
};

export function EntityConsolidationView({ details }: { details: EntityConsolidationDetails | null }) {
  if (!details) {
    return (
      <div style={{ padding: 28, color: "var(--text-secondary)" }}>
        No entity consolidation report available for this case yet — run (or re-run) the pipeline from the Case
        Queue to generate it.
      </div>
    );
  }

  const matchesByEntityId = new Map(details.variant_matches.map((vm) => [vm.canonical_entity_id, vm.matches]));
  const sortedEntities = [...details.entities].sort((a, b) => {
    const aMulti = a.raw_name_variants.length > 1 ? 0 : 1;
    const bMulti = b.raw_name_variants.length > 1 ? 0 : 1;
    if (aMulti !== bMulti) return aMulti - bMulti;
    return a.canonical_name.localeCompare(b.canonical_name);
  });

  return (
    <div style={{ padding: 28, display: "flex", flexDirection: "column", gap: 24, maxWidth: 1040 }}>
      <div>
        <div style={{ fontSize: "var(--text-xl)", fontWeight: 700, marginBottom: 4 }}>Entity Consolidation</div>
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          Every raw counterparty mention on this case&rsquo;s transactions and correspondent legs, resolved to a stable
          canonical entity — the foundation every downstream module (patterns, network, AI decision) builds on.
        </div>
      </div>

      <HowItWorksCard details={details} />
      <OutcomeSummaryCard details={details} />
      <EntitiesCard entities={sortedEntities} matchesByEntityId={matchesByEntityId} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// How it works — the math model, live-sourced from the actual algorithm
// constants (see backend/pipeline_graph/audit_hook.py's _FS_FIELD_REFERENCE)
// ---------------------------------------------------------------------------

function HowItWorksCard({ details }: { details: EntityConsolidationDetails }) {
  const [open, setOpen] = useState(true);
  return (
    <Card>
      <div onClick={() => setOpen((v) => !v)} style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", marginBottom: open ? 16 : 0 }}>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={16} color="var(--text-secondary)" />
        <span style={{ fontWeight: 700, fontSize: "var(--text-base)" }}>How Consolidation Works</span>
      </div>
      {open && (
        <>
          <div style={{ fontSize: "var(--text-sm)", color: "var(--grey-700)", lineHeight: "var(--leading-relaxed)", marginBottom: 14 }}>
            Two resolution paths, depending on whether a mention is already an HSBC customer:
          </div>
          <Section title="HSBC-internal counterparties">
            <div style={{ fontSize: "var(--text-sm)", color: "var(--grey-700)", lineHeight: "var(--leading-relaxed)" }}>
              Resolved deterministically to a stable per-customer ID (<code>CE-INT-&#123;customer_id&#125;</code>) — no
              fuzzy matching needed, they&rsquo;re already deduplicated in the customer record.
            </div>
          </Section>
          <Section title="External counterparties — Fellegi-Sunter probabilistic linkage">
            <div style={{ fontSize: "var(--text-sm)", color: "var(--grey-700)", lineHeight: "var(--leading-relaxed)", marginBottom: 10 }}>
              Each mention is compared against candidate entities on up to 4 fields. Every field contributes an{" "}
              <strong>agreement weight</strong> (<code>log2(m/u)</code>) if it matches, or a{" "}
              <strong>disagreement weight</strong> (<code>log2((1-m)/(1-u))</code>) if it doesn&rsquo;t — where{" "}
              <code>m</code> is the probability the field agrees given a true match, and <code>u</code> is the
              probability it agrees given a non-match. Weights sum across fields; a total at or above the match
              threshold means the mention is merged into that entity rather than starting a new one.
            </div>
            <FieldReferenceTable rows={details.field_reference} />
            <Note>
              Name is the dominant, near-decisive signal (agree ≈ +{fmt(details.field_reference[0]?.agreement_weight)}) — banking
              metadata is deliberately weak corroborating evidence, not a disqualifier: real corporates route
              cross-border trade through many different correspondent banks/accounts, and layering specifically
              exploits this by routing each hop through a different bank, which must never be allowed to veto a
              strong name match.
            </Note>
            <Formula>
              {`name match pre-check: normalized similarity ratio ≥ ${details.name_similarity_match_ratio} (legal-suffix-stripped, e.g. "LTD"/"LLC"/"FZE" removed before comparing)`}
            </Formula>
            <Formula strong>{`match if: Σ field weights ≥ ${details.match_weight_threshold} (log2 units)`}</Formula>
          </Section>
          <Section title="Incremental matching order">
            <div style={{ fontSize: "var(--text-sm)", color: "var(--grey-700)", lineHeight: "var(--leading-relaxed)" }}>
              Each mention is matched against the <strong>already-persisted canonical entity registry first</strong>{" "}
              — the registry that persists across every case ever processed, which is what makes cross-case linkage
              possible — then against entities newly created earlier in this same run. That second part is what lets
              two differently-spelled mentions of the same counterparty collapse into one entity within a single
              case, even on a completely fresh database with no prior history: the first mention creates the entity,
              and it immediately becomes a candidate for every mention processed afterward.
            </div>
          </Section>
        </>
      )}
    </Card>
  );
}

function FieldReferenceTable({ rows }: { rows: EntityConsolidationDetails["field_reference"] }) {
  return (
    <table style={{ width: "100%", fontSize: "var(--text-sm)", borderCollapse: "collapse", marginBottom: 10 }}>
      <thead>
        <tr>
          {["Field", "m (agree | true match)", "u (agree | non-match)", "Agreement wt", "Disagreement wt"].map((h) => (
            <th key={h} style={{ textAlign: h === "Field" ? "left" : "right", padding: "6px 8px", color: "var(--text-secondary)", fontSize: 11, fontWeight: 700, borderBottom: "1px solid var(--border-default)" }}>
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.field}>
            <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)" }}>{humanizeField(r.field)}</td>
            <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{r.m_probability}</td>
            <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{r.u_probability}</td>
            <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: ACCENT }}>+{r.agreement_weight}</td>
            <td style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-default)", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{r.disagreement_weight}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function humanizeField(field: string): string {
  return field.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function fmt(n: number | undefined): string {
  return n == null ? "—" : String(n);
}

// ---------------------------------------------------------------------------
// Outcome summary — stat tiles for this case
// ---------------------------------------------------------------------------

function OutcomeSummaryCard({ details }: { details: EntityConsolidationDetails }) {
  return (
    <Card>
      <SectionHeading
        title="Outcome for This Case"
        subtitle="What consolidation actually resolved — the live output of the algorithm above, run against this case's real data."
      />
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 16 }}>
        <Stat label="Raw Mentions Processed" value={details.case_raw_mention_count} />
        <Stat label="Canonical Entities" value={details.case_entity_count} />
        <Stat label="Consolidated (2+ mentions)" value={details.consolidated_entity_count} highlight={details.consolidated_entity_count > 0} />
        <Stat label="HSBC-Internal" value={details.case_internal_entity_count} />
        <Stat label="External" value={details.case_external_entity_count} />
      </div>
    </Card>
  );
}

function Stat({ label, value, highlight }: { label: string; value: number; highlight?: boolean }) {
  return (
    <div>
      <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "var(--tracking-wide)" }}>
        {label}
      </div>
      <div style={{ fontSize: "var(--text-2xl)", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: highlight ? ACCENT : "var(--ink-black)" }}>
        {value}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Entities — expandable rows, consolidated (multi-variant) entities first
// ---------------------------------------------------------------------------

function EntitiesCard({
  entities,
  matchesByEntityId,
}: {
  entities: CanonicalEntityRecord[];
  matchesByEntityId: Map<string, VariantMatchExplanation[]>;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(entities.filter((e) => e.raw_name_variants.length > 1).map((e) => e.canonical_entity_id))
  );
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <Card>
      <SectionHeading title="Resolved Entities" subtitle="Every canonical entity this case's mentions resolved to. Consolidated entities (2+ raw variants) are listed first." />
      {entities.length === 0 ? (
        <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>No entities resolved for this case.</div>
      ) : (
        entities.map((e) => (
          <EntityRow
            key={e.canonical_entity_id}
            entity={e}
            matches={matchesByEntityId.get(e.canonical_entity_id) ?? []}
            expanded={expanded.has(e.canonical_entity_id)}
            onToggle={() => toggle(e.canonical_entity_id)}
          />
        ))
      )}
    </Card>
  );
}

function EntityRow({
  entity,
  matches,
  expanded,
  onToggle,
}: {
  entity: CanonicalEntityRecord;
  matches: VariantMatchExplanation[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const isConsolidated = entity.raw_name_variants.length > 1;
  return (
    <div style={{ border: "1px solid var(--border-default)", borderRadius: "var(--radius-md)", marginBottom: 8, overflow: "hidden" }}>
      <div onClick={onToggle} style={{ padding: "12px 14px", cursor: "pointer", display: "flex", alignItems: "center", gap: 14, background: expanded ? "var(--grey-50)" : "var(--white)" }}>
        <Icon name={expanded ? "chevron-down" : "chevron-right"} size={16} color="var(--text-secondary)" />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontWeight: 600, fontSize: "var(--text-sm)" }}>{entity.canonical_name}</span>
            {isConsolidated && (
              <Badge tone="brand" size="sm">
                {entity.raw_name_variants.length} mentions merged
              </Badge>
            )}
            {entity.is_hsbc_customer && (
              <Badge tone="neutral" size="sm">
                HSBC Customer
              </Badge>
            )}
          </div>
          <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", marginTop: 4 }}>
            {PARTY_TYPE_LABEL[entity.entity_type] ?? entity.entity_type} · confidence {Math.round(entity.match_confidence * 100)}%
          </div>
        </div>
      </div>
      {expanded && (
        <div style={{ padding: 16, borderTop: "1px solid var(--border-default)" }}>
          <Section title={`Raw Name Variants (${entity.raw_name_variants.length})`}>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {entity.raw_name_variants.map((v, i) => (
                <div key={i} style={{ fontSize: "var(--text-sm)", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}>
                  &ldquo;{v}&rdquo;
                </div>
              ))}
            </div>
          </Section>

          {matches.length > 0 && (
            <Section title="Why These Merged — Recomputed Match Math">
              {matches.map((m, i) => (
                <div key={i} style={{ background: ACCENT_TINT, borderRadius: "var(--radius-sm)", padding: 10, marginBottom: 8 }}>
                  <div style={{ fontSize: "var(--text-xs)", marginBottom: 4 }}>
                    <code>&ldquo;{m.variant_a}&rdquo;</code> → <code>{m.normalized_a}</code>
                    <br />
                    <code>&ldquo;{m.variant_b}&rdquo;</code> → <code>{m.normalized_b}</code>
                  </div>
                  <div style={{ fontSize: "var(--text-xs)", color: ACCENT, fontWeight: 700 }}>
                    similarity ratio {m.similarity_ratio} → name field {m.name_field_agrees ? "agrees" : "disagrees"}, weight{" "}
                    {m.name_agreement_weight >= 0 ? "+" : ""}
                    {m.name_agreement_weight}
                  </div>
                </div>
              ))}
              <Note>
                Only the name field is reconstructable after the fact (bank BIC/account country/account number are
                aggregated onto the entity, not kept per-mention) — but name is by far the dominant signal, so it is
                the representative figure for why these mentions matched.
              </Note>
            </Section>
          )}

          <Section title="Known Attributes">
            <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "var(--text-sm)" }}>
              {entity.known_bank_bics.length > 0 && <Row label="Bank BICs" value={entity.known_bank_bics.join(", ")} />}
              {entity.known_account_countries.length > 0 && <Row label="Account countries" value={entity.known_account_countries.join(", ")} />}
              {entity.known_account_number_last4s.length > 0 && <Row label="Account numbers (last 4)" value={entity.known_account_number_last4s.join(", ")} />}
              {entity.first_seen_date && <Row label="First seen" value={formatDate(entity.first_seen_date)} />}
              {entity.last_seen_date && <Row label="Last seen" value={formatDate(entity.last_seen_date)} />}
            </div>
          </Section>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared presentation helpers (same style as Score Breakdown)
// ---------------------------------------------------------------------------

function SectionHeading({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ fontSize: "var(--text-md)", fontWeight: 700, marginBottom: 4 }}>{title}</div>
      <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>{subtitle}</div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div style={{ marginBottom: 18 }}>
      <div style={{ fontSize: "var(--text-2xs)", fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "var(--tracking-wide)", marginBottom: 8 }}>
        {title}
      </div>
      {children}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between" }}>
      <span style={{ color: "var(--text-secondary)" }}>{label}</span>
      <span style={{ fontWeight: 600 }}>{value}</span>
    </div>
  );
}

function Formula({ children, strong = false }: { children: ReactNode; strong?: boolean }) {
  return (
    <div
      style={{
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: "var(--text-xs)",
        background: strong ? ACCENT_TINT : "var(--grey-50)",
        border: "1px solid var(--border-default)",
        borderLeft: `${strong ? 4 : 3}px solid ${ACCENT}`,
        borderRadius: "var(--radius-sm)",
        padding: "8px 10px",
        marginBottom: 6,
        fontWeight: strong ? 700 : 500,
        color: "var(--ink-black)",
      }}
    >
      {children}
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        fontSize: "var(--text-xs)",
        color: ACCENT,
        background: ACCENT_TINT,
        lineHeight: "var(--leading-relaxed)",
        margin: "6px 0 10px",
        padding: "8px 10px",
        borderRadius: "var(--radius-sm)",
        borderLeft: `3px solid ${ACCENT}`,
      }}
    >
      {children}
    </div>
  );
}
