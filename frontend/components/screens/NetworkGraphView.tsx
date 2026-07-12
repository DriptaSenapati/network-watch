"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import cytoscape, { type Core, type ElementDefinition, type EventObject } from "cytoscape";
import { Badge } from "@/components/data-display/Badge";
import { Tag } from "@/components/data-display/Tag";
import { Button } from "@/components/core/Button";
import { IconButton } from "@/components/core/IconButton";
import { Icon } from "@/components/core/Icon";
import { Dialog } from "@/components/feedback/Dialog";
import type {
  GraphNodeRecord,
  GraphEdgeRecord,
  CanonicalEntityRecord,
  CounterpartyEnrichmentRecord,
  TransactionRecord,
  CorrespondentTransactionRecord,
  PatternRecord,
  EntityScoreBreakdown,
} from "@/lib/db/types";
import {
  riskLevelForScore,
  RISK_LEVEL_TONE,
  buildNodeNarrative,
  buildEdgeNarrative,
  computeEdgeRisk,
  computeEdgeStats,
  computeCorrespondentLegRisk,
  buildCorrespondentLegNarrative,
  riskFlagsForTxn,
  edgeOwnerNodeId,
  findPathEdges,
  type RiskLevel,
  type EdgeStats,
  type EdgeRiskInfo,
} from "@/lib/networkRisk";
import { nodeIconDataUri, iconKindForEntityType } from "@/lib/nodeIcons";

export interface NodeDetail {
  entity: CanonicalEntityRecord;
  enrichment: CounterpartyEnrichmentRecord | null;
  transactions: TransactionRecord[];
}

const PATTERN_LABEL: Record<string, string> = {
  CIRCULAR_FLOW: "Circular Flow",
  STRUCTURING: "Structuring",
  PASS_THROUGH: "Pass-Through Layering",
  MULE_FAN_IN: "Mule Fan-In",
  CROSS_CASE: "Cross-Case Link",
};

const PATTERN_ICON: Record<string, string> = {
  CIRCULAR_FLOW: "↻",
  STRUCTURING: "▦",
  PASS_THROUGH: "→",
  MULE_FAN_IN: "⇶",
  CROSS_CASE: "⛓",
};

// Local to this canvas — the shared semantic palette (colors.css) covers risk
// bands, not the 5-way pattern-type categorical distinction this view needs.
// Literal hex, not CSS var() — Cytoscape draws to <canvas>, which (unlike the
// DOM/CSSOM) never resolves custom properties.
const PATTERN_COLOR: Record<string, string> = {
  CIRCULAR_FLOW: "#6B3FA0",
  STRUCTURING: "#B8720A",
  PASS_THROUGH: "#1D6FA5",
  MULE_FAN_IN: "#B3121B",
  CROSS_CASE: "#0F766E",
};

const HEX = {
  brandRed: "#DB0011",
  brandRedTint: "#FDE8EA",
  ink: "#1A1A1A",
  white: "#FFFFFF",
  grey400: "#9AA0A6",
  grey700: "#3A3D42",
  sanctions: "#6B3FA0",
  edd: "#B8720A",
} as const;

// Reserved exclusively for "this is the current selection" — ink-black appears
// nowhere else in the entity-type, risk-level, or pattern-category palettes, so a
// selected element never reads as just another color-coded state.
const SELECTION_COLOR = HEX.ink;

type Selection = { kind: "node"; id: string } | { kind: "edge"; id: string } | null;

function toRendered(cy: Core, pos: { x: number; y: number }) {
  const zoom = cy.zoom();
  const pan = cy.pan();
  return { x: pos.x * zoom + pan.x, y: pos.y * zoom + pan.y };
}

export function NetworkGraphView({
  nodes,
  edges,
  patterns,
  detailsByNodeId,
  transactionsById,
  correspondentByTxnId,
  entityBreakdownByKey,
  subjectCustomerType,
  initialPatternId,
}: {
  nodes: GraphNodeRecord[];
  edges: GraphEdgeRecord[];
  patterns: PatternRecord[];
  detailsByNodeId: Record<string, NodeDetail>;
  transactionsById: Record<string, TransactionRecord>;
  correspondentByTxnId: Record<string, CorrespondentTransactionRecord>;
  entityBreakdownByKey: Record<string, EntityScoreBreakdown>;
  /** The subject's own Customer.customer_type ("Individual"/"Corporate") — the
   * SUBJECT graph node carries no entity_type of its own (canonical_entity_id is
   * null for it), so the icon kind has to be resolved from the case's customer
   * record instead of detailsByNodeId. */
  subjectCustomerType: string;
  initialPatternId?: string;
}) {
  const subjectKind = iconKindForEntityType(subjectCustomerType);
  const containerRef = useRef<HTMLDivElement>(null);
  const cyRef = useRef<Core | null>(null);
  const prevSelectedElRef = useRef<cytoscape.SingularElementArgument | null>(null);

  const [selection, setSelection] = useState<Selection>(null);
  const [highlightPatternId, setHighlightPatternId] = useState<string | null>(initialPatternId ?? null);
  const [txnDialogOpen, setTxnDialogOpen] = useState(false);
  const [hoverTip, setHoverTip] = useState<{ x: number; y: number; text: string } | null>(null);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.node_id, n])), [nodes]);
  const subjectNode = useMemo(() => nodes.find((n) => n.entity_type === "SUBJECT"), [nodes]);

  // Which pattern(s) each node belongs to. network_construction already flags
  // pattern_participant reliably on subject/entity nodes; participant_node_ids
  // itself is never populated by pattern_detection, so canonical-entity-id
  // membership is the robust cross-check.
  const nodePatternIds = useMemo(() => {
    const map = new Map<string, Set<string>>();
    const add = (nodeId: string, patternId: string) => {
      if (!map.has(nodeId)) map.set(nodeId, new Set());
      map.get(nodeId)!.add(patternId);
    };
    for (const p of patterns) {
      const memberEntityIds = new Set(p.participant_canonical_entity_ids);
      for (const n of nodes) {
        if (n.canonical_entity_id && memberEntityIds.has(n.canonical_entity_id)) add(n.node_id, p.pattern_id);
        if (n.entity_type === "SUBJECT" && n.pattern_participant) add(n.node_id, p.pattern_id);
      }
    }
    return map;
  }, [patterns, nodes]);

  const nodeInfo = useMemo(() => {
    const map = new Map<string, { score: number; level: RiskLevel; hardFlagged: boolean; narrative: string; breakdown?: EntityScoreBreakdown }>();
    for (const n of nodes) {
      const breakdown = entityBreakdownByKey[n.canonical_entity_id ?? n.node_id];
      const score = breakdown?.entity_score ?? n.risk_score ?? 0;
      const hardFlagged = !!breakdown?.sanctions_floor_applied || n.watchlist_flags.includes("SANCTIONS");
      const level = riskLevelForScore(score, hardFlagged);
      const patternLabels = Array.from(nodePatternIds.get(n.node_id) ?? [])
        .map((pid) => PATTERN_LABEL[patterns.find((p) => p.pattern_id === pid)?.pattern_type ?? ""])
        .filter((x): x is string => !!x);
      const narrative = buildNodeNarrative(n, breakdown, patternLabels);
      map.set(n.node_id, { score, level, hardFlagged, narrative, breakdown });
    }
    return map;
  }, [nodes, entityBreakdownByKey, nodePatternIds, patterns]);

  const edgeInfo = useMemo(() => {
    const map = new Map<
      string,
      { stats: EdgeStats; risk: EdgeRiskInfo; narrative: string; ownerId: string; correspondentLeg?: CorrespondentTransactionRecord; priorCaseNode?: GraphNodeRecord }
    >();
    for (const e of edges) {
      const ownerId = edgeOwnerNodeId(e, nodeById);
      const counterpartyId = ownerId === e.source_node_id ? e.target_node_id : e.source_node_id;
      const ownerLabel = nodeById.get(ownerId)?.label ?? ownerId;
      const counterpartyLabel = nodeById.get(counterpartyId)?.label ?? counterpartyId;

      if (e.edge_kind === "CORRESPONDENT_LEG") {
        const leg = correspondentByTxnId[e.correspondent_txn_ids[0]];
        if (leg) {
          const risk = computeCorrespondentLegRisk(leg, patterns, (t) => PATTERN_COLOR[t] ?? HEX.sanctions);
          const narrative = buildCorrespondentLegNarrative(leg);
          const stats: EdgeStats = {
            txns: [],
            txnCount: 0,
            totalUsd: leg.amount_usd,
            debitCount: 0,
            debitUsd: 0,
            creditCount: 0,
            creditUsd: 0,
            dateRange: [leg.transaction_date, leg.transaction_date],
            ownerLabel,
            counterpartyLabel,
          };
          map.set(e.edge_id, { stats, risk, narrative, ownerId, correspondentLeg: leg });
          continue;
        }
      }

      if (e.edge_kind === "PRIOR_CASE_LINK") {
        // Not backed by any transaction — its "value" is a recency-decayed
        // contribution score (on the target PRIOR_CASE node's risk_score), never a
        // txn count or a dollar amount. Showing 0/$0 here would misreport it.
        const priorCaseNode = nodeById.get(e.target_node_id);
        const risk = computeEdgeRisk(e, { txns: [], txnCount: 0, totalUsd: 0, debitCount: 0, debitUsd: 0, creditCount: 0, creditUsd: 0, dateRange: null, ownerLabel, counterpartyLabel }, patterns, (t) => PATTERN_COLOR[t] ?? HEX.sanctions);
        const narrative = priorCaseNode
          ? `${priorCaseNode.label} contributes ${Math.round(priorCaseNode.risk_score ?? 0)} recency-weighted points to the subject's entity score — not a transaction flow.`
          : "Prior-case linkage — contributes recency-weighted history, not a transaction flow.";
        map.set(e.edge_id, {
          stats: { txns: [], txnCount: 0, totalUsd: 0, debitCount: 0, debitUsd: 0, creditCount: 0, creditUsd: 0, dateRange: null, ownerLabel, counterpartyLabel },
          risk,
          narrative,
          ownerId,
          priorCaseNode,
        });
        continue;
      }

      const txns = e.transaction_ids.map((id) => transactionsById[id]).filter((t): t is TransactionRecord => !!t);
      const stats = computeEdgeStats(e, txns, ownerLabel, counterpartyLabel);
      const risk = computeEdgeRisk(e, stats, patterns, (t) => PATTERN_COLOR[t] ?? HEX.sanctions);
      const narrative = buildEdgeNarrative(risk, stats);
      map.set(e.edge_id, { stats, risk, narrative, ownerId });
    }
    return map;
  }, [edges, transactionsById, correspondentByTxnId, nodeById, patterns]);

  const maxTxnCount = Math.max(1, ...edges.map((e) => e.txn_count));

  const elements = useMemo((): ElementDefinition[] => {
    const els: ElementDefinition[] = [];
    for (const n of nodes) {
      const info = nodeInfo.get(n.node_id)!;
      const patternIdsForNode = Array.from(nodePatternIds.get(n.node_id) ?? []);
      const isSubject = n.entity_type === "SUBJECT";
      const isPriorCase = n.entity_type === "PRIOR_CASE";
      const isSupernode = n.is_supernode;
      const size = isSupernode ? 64 : isSubject ? 76 : 34 + (info.score / 100) * 30;
      const detail = detailsByNodeId[n.node_id];
      // The icon glyph itself carries entity-type identity now (person / building /
      // clipboard) — no separate shape or per-type color needed to tell them apart.
      const kind = isPriorCase ? "prior-case" : isSubject ? subjectKind : iconKindForEntityType(detail?.entity.entity_type);
      const isWatchlisted = n.watchlist_flags.length > 0;
      const patternColor = patternIdsForNode.length
        ? PATTERN_COLOR[patterns.find((p) => p.pattern_id === patternIdsForNode[0])?.pattern_type ?? ""] ?? HEX.sanctions
        : null;
      // The icon glyph is the only identity/state channel now — no border or fill
      // shape behind any entity-level node (subject included). Priority: subject is
      // always red; watchlist/PEP takes priority over pattern membership; prior-case
      // keeps its own fixed amber so it reads distinctly from a plain clean entity;
      // everything else falls back to the neutral resting color.
      const iconColor = isSubject
        ? HEX.brandRed
        : isWatchlisted
        ? HEX.sanctions
        : isPriorCase
        ? HEX.edd
        : (patternColor ?? HEX.grey700);

      els.push({
        data: {
          id: n.node_id,
          kind: "node",
          label: n.label,
          shape: isSupernode ? "round-rectangle" : "ellipse",
          // The icon IS the node — no background shape/circle behind it for any
          // entity-level node. The supernode is the one exception: it represents a
          // collapsed group, not a single entity, so it keeps its own dashed box.
          icon: isSupernode ? "" : nodeIconDataUri(kind, iconColor),
          iconScale: "80%",
          size,
          fill: HEX.white,
          bgOpacity: isSupernode ? 1 : 0,
          borderColor: HEX.grey400,
          borderWidth: isSupernode ? 2 : 0,
          borderStyle: isSupernode ? "dashed" : "solid",
          patternIds: patternIdsForNode,
        },
      });
    }
    for (const e of edges) {
      const info = edgeInfo.get(e.edge_id)!;
      const isCorrespondentLeg = e.edge_kind === "CORRESPONDENT_LEG";
      const width = e.edge_kind === "PRIOR_CASE_LINK" || isCorrespondentLeg ? 1.5 : 1 + (e.txn_count / maxTxnCount) * 4;
      const bidirectional = info.stats.debitUsd > 0 && info.stats.creditUsd > 0;
      const flowFromSourceToTarget = info.stats.debitUsd >= info.stats.creditUsd ? info.ownerId === e.source_node_id : info.ownerId !== e.source_node_id;
      // A correspondent leg's direction is stated by the data itself
      // (originator=source -> beneficiary=target), never inferred from debit/credit.
      els.push({
        data: {
          id: e.edge_id,
          kind: "edge",
          source: e.source_node_id,
          target: e.target_node_id,
          width,
          color: info.risk.color,
          lineStyle: e.edge_kind === "PRIOR_CASE_LINK" || isCorrespondentLeg ? "dashed" : "solid",
          targetArrow: isCorrespondentLeg || (e.edge_kind === "TRANSACTION" && info.stats.txnCount > 0 && flowFromSourceToTarget) ? "triangle" : "none",
          sourceArrow: !isCorrespondentLeg && e.edge_kind === "TRANSACTION" && info.stats.txnCount > 0 && (bidirectional || !flowFromSourceToTarget) ? "triangle" : "none",
          patternIds: info.risk.patternIds,
        },
      });
    }
    return els;
  }, [nodes, edges, nodeInfo, edgeInfo, nodePatternIds, patterns, detailsByNodeId, maxTxnCount, subjectKind]);

  // Init Cytoscape once per mount (App Router remounts this component on
  // case navigation, so a fresh instance per case is correct, not wasteful).
  useEffect(() => {
    if (!containerRef.current) return;
    const cy = cytoscape({
      container: containerRef.current,
      elements,
      minZoom: 0.3,
      maxZoom: 2.5,
      wheelSensitivity: 0.25,
      style: [
        {
          selector: "node",
          style: {
            "background-color": "data(fill)",
            "background-opacity": "data(bgOpacity)",
            width: "data(size)",
            height: "data(size)",
            shape: "data(shape)",
            "border-width": "data(borderWidth)",
            "border-color": "data(borderColor)",
            "border-style": "data(borderStyle)",
            label: "data(label)",
            "text-valign": "bottom",
            "text-halign": "center",
            "text-margin-y": 8,
            "font-size": 10,
            "font-weight": 600,
            "font-family": "Inter, sans-serif",
            color: HEX.ink,
            "text-wrap": "ellipsis",
            "text-max-width": "90px",
            "text-background-color": "#FAFAFA",
            "text-background-opacity": 0.85,
            "text-background-padding": "2px",
            "text-background-shape": "roundrectangle",
          },
        },
        {
          selector: 'node[icon != ""]',
          style: {
            "background-image": "data(icon)",
            "background-fit": "contain",
            "background-width": "data(iconScale)",
            "background-height": "data(iconScale)",
            "background-clip": "none",
          },
        },
        {
          selector: "edge",
          style: {
            width: "data(width)",
            "line-color": "data(color)",
            "target-arrow-color": "data(color)",
            "source-arrow-color": "data(color)",
            "target-arrow-shape": "data(targetArrow)",
            "source-arrow-shape": "data(sourceArrow)",
            "arrow-scale": 1.2,
            "curve-style": "bezier",
            "line-style": "data(lineStyle)",
            opacity: 0.85,
          },
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
      layout: {
        name: "concentric",
        concentric: (node: cytoscape.NodeSingular) => 100 - (nodeById.get(node.id())?.hop ?? 0) * 10,
        levelWidth: () => 1,
        minNodeSpacing: 45,
        animate: false,
        fit: true,
        padding: 48,
      } as cytoscape.LayoutOptions,
    });
    cyRef.current = cy;

    cy.on("tap", "node", (evt: EventObject) => setSelection({ kind: "node", id: evt.target.id() }));
    cy.on("tap", "edge", (evt: EventObject) => setSelection({ kind: "edge", id: evt.target.id() }));
    cy.on("tap", (evt: EventObject) => {
      if (evt.target === cy) setSelection(null);
    });
    cy.on("mouseover", "node", (evt: EventObject) => {
      const n = evt.target;
      const info = nodeInfo.get(n.id());
      const rp = toRendered(cy, n.position());
      setHoverTip({ x: rp.x, y: rp.y - n.data("size") / 2 - 10, text: `${n.data("label")} · Risk ${info ? Math.round(info.score) : "—"} (${info?.level ?? "—"})` });
    });
    cy.on("mouseout", "node", () => setHoverTip(null));
    cy.on("mouseover", "edge", (evt: EventObject) => {
      const e = evt.target;
      const info = edgeInfo.get(e.id());
      const rp = toRendered(cy, e.midpoint());
      const text = info?.priorCaseNode
        ? `${info.risk.level} risk · prior case · ${Math.round(info.priorCaseNode.risk_score ?? 0)} pts`
        : info?.correspondentLeg
        ? `${info.risk.level} risk · correspondent leg · $${info.stats.totalUsd.toLocaleString()}`
        : info
        ? `${info.risk.level} risk · ${info.stats.txnCount} txn(s) · $${info.stats.totalUsd.toLocaleString()}`
        : "";
      setHoverTip({ x: rp.x, y: rp.y - 12, text });
    });
    cy.on("mouseout", "edge", () => setHoverTip(null));
    cy.on("pan zoom", () => setHoverTip(null));

    return () => {
      cy.destroy();
      cyRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pattern-focus dimming, driven purely by JS data lookups (not CSS selectors,
  // which can't match array-valued data cleanly).
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.batch(() => {
      cy.elements().forEach((el) => {
        const pids: string[] = el.data("patternIds") ?? [];
        const dim = highlightPatternId ? !pids.includes(highlightPatternId) : false;
        el.style("opacity", dim ? 0.12 : el.isEdge() ? 0.85 : 1);
      });
    });
  }, [highlightPatternId]);

  // Selection highlight, applied as inline style overrides so it doesn't fight
  // the data-driven base stylesheet.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    if (prevSelectedElRef.current && prevSelectedElRef.current.length) {
      prevSelectedElRef.current.removeStyle();
    }
    if (!selection) {
      prevSelectedElRef.current = null;
      return;
    }
    const el = cy.getElementById(selection.id);
    if (el && el.length) {
      if (selection.kind === "node") {
        el.style({
          "border-width": 4,
          "border-color": SELECTION_COLOR,
          "underlay-color": SELECTION_COLOR,
          "underlay-opacity": 0.18,
          "underlay-padding": 8,
          "underlay-shape": (el.data("shape") as string | undefined) ?? "ellipse",
        });
      } else {
        const width = (el.data("width") as number | undefined) ?? 2;
        el.style({ width: width + 2, "line-color": SELECTION_COLOR, "target-arrow-color": SELECTION_COLOR, "source-arrow-color": SELECTION_COLOR });
      }
      prevSelectedElRef.current = el;
    }
  }, [selection]);

  const zoomBy = (factor: number) => {
    const cy = cyRef.current;
    if (!cy) return;
    const w = containerRef.current?.clientWidth ?? 0;
    const h = containerRef.current?.clientHeight ?? 0;
    cy.zoom({ level: cy.zoom() * factor, renderedPosition: { x: w / 2, y: h / 2 } });
  };
  const fitView = () => cyRef.current?.fit(undefined, 48);

  const selected = selection?.kind === "node" ? nodeById.get(selection.id) : null;
  const selectedEdge = selection?.kind === "edge" ? edges.find((e) => e.edge_id === selection.id) : null;
  const selectedNodeInfo = selected ? nodeInfo.get(selected.node_id) : undefined;
  const selectedEdgeInfo = selectedEdge ? edgeInfo.get(selectedEdge.edge_id) : undefined;

  const pathEdges = useMemo(() => {
    if (!selected || !subjectNode) return [];
    if (selected.entity_type === "PRIOR_CASE") return [];
    if (selected.node_id === subjectNode.node_id) {
      return edges.filter((e) => e.edge_kind !== "PRIOR_CASE_LINK" && (e.source_node_id === subjectNode.node_id || e.target_node_id === subjectNode.node_id));
    }
    return findPathEdges(subjectNode.node_id, selected.node_id, edges);
  }, [selected, subjectNode, edges]);

  const dialogLegs = selectedEdge
    ? [{ edge: selectedEdge, isDirect: true }]
    : pathEdges.map((e) => ({ edge: e, isDirect: e.source_node_id === subjectNode?.node_id || e.target_node_id === subjectNode?.node_id }));

  return (
    <div style={{ display: "flex", height: "calc(100vh - 232px)" }}>
      <div
        style={{
          width: 260,
          borderRight: "1px solid var(--border-default)",
          padding: 18,
          overflowY: "auto",
          flexShrink: 0,
          background: "var(--white)",
        }}
      >
        <div style={{ fontSize: "var(--text-sm)", fontWeight: 700, marginBottom: 10 }}>Legend</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: "var(--text-xs)", color: "var(--grey-700)" }}>
          {[
            { kind: subjectKind, label: "Subject (this customer) — red icon, largest node", color: HEX.brandRed },
            { kind: "individual" as const, label: "Individual — person icon", color: HEX.grey700 },
            { kind: "corporate" as const, label: "Corporate — building icon", color: HEX.grey700 },
            { kind: "prior-case" as const, label: "Prior Case — clipboard icon, amber", color: HEX.edd },
          ].map(({ kind, label, color }, i) => (
            <div key={`${kind}-${i}`} style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <img src={nodeIconDataUri(kind, color)} width={16} height={16} alt="" />
              {label}
            </div>
          ))}
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ color: "var(--risk-sanctions)", fontSize: 14, width: 14, textAlign: "center" }}>◆</span>
            Watchlist / PEP / Sanctions (icon color)
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span
              style={{
                width: 14,
                height: 14,
                borderRadius: "50%",
                border: `3px solid ${SELECTION_COLOR}`,
                boxShadow: `0 0 0 3px ${SELECTION_COLOR}2e`,
                flexShrink: 0,
              }}
            />
            Selected node/edge
          </div>
          <div style={{ height: 1, background: "var(--border-default)", margin: "4px 0" }} />
          <div style={{ fontWeight: 700, color: "var(--ink-black)" }}>Edges</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 20, height: 0, borderTop: "2px dotted var(--grey-500)" }} />
            Prior Case Link
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 20, height: 0, borderTop: "2px dashed #0E5C87" }} />
            Correspondent leg — true flow revealed
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 20, height: 0, borderTop: "3px solid var(--grey-400)" }} />
            Thickness = tx volume
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Icon name="arrow-up-right" size={13} color="var(--grey-600)" />
            Arrow = direction of funds
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 20, height: 0, borderTop: "3px solid var(--risk-edd)" }} />
            Warning-flag transaction
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 20, height: 0, borderTop: "3px solid var(--risk-sar)" }} />
            FATF-blacklist transaction
          </div>
          <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", marginTop: 2 }}>Click any node or edge for full detail.</div>
          {patterns.length > 0 && (
            <>
              <div style={{ height: 1, background: "var(--border-default)", margin: "4px 0" }} />
              <div style={{ fontWeight: 700, color: "var(--ink-black)" }}>Detected Patterns</div>
              {patterns.map((p) => (
                <div
                  key={p.pattern_id}
                  onClick={() => setHighlightPatternId(highlightPatternId === p.pattern_id ? null : p.pattern_id)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    cursor: "pointer",
                    fontWeight: highlightPatternId === p.pattern_id ? 700 : 500,
                    color: highlightPatternId === p.pattern_id ? "var(--ink-black)" : "var(--grey-700)",
                  }}
                >
                  <span style={{ color: PATTERN_COLOR[p.pattern_type] ?? "var(--risk-sanctions)", fontSize: 14, width: 14 }}>
                    {PATTERN_ICON[p.pattern_type] ?? "◆"}
                  </span>
                  {PATTERN_LABEL[p.pattern_type] ?? p.pattern_type}
                </div>
              ))}
            </>
          )}
        </div>
      </div>

      <div style={{ flex: 1, position: "relative", background: "var(--grey-50)", overflow: "hidden", display: "flex", flexDirection: "column" }}>
        {patterns.length > 0 && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", padding: "12px 16px", borderBottom: "1px solid var(--border-default)", background: "var(--white)" }}>
            <span style={{ fontSize: "var(--text-xs)", fontWeight: 700, color: "var(--text-secondary)", alignSelf: "center", marginRight: 4 }}>
              ⚠ {patterns.length} pattern{patterns.length === 1 ? "" : "s"} detected:
            </span>
            {patterns.map((p) => {
              const active = highlightPatternId === p.pattern_id;
              const color = PATTERN_COLOR[p.pattern_type] ?? "var(--risk-sanctions)";
              return (
                <span
                  key={p.pattern_id}
                  onClick={() => setHighlightPatternId(active ? null : p.pattern_id)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 10px",
                    borderRadius: "var(--radius-pill)",
                    fontSize: "var(--text-xs)",
                    fontWeight: 700,
                    cursor: "pointer",
                    color: active ? "#fff" : color,
                    background: active ? color : `${color}1a`,
                    border: `1px solid ${color}`,
                  }}
                >
                  {PATTERN_ICON[p.pattern_type] ?? "◆"} {PATTERN_LABEL[p.pattern_type] ?? p.pattern_type}
                </span>
              );
            })}
          </div>
        )}

        <div style={{ flex: 1, position: "relative" }}>
          <div ref={containerRef} style={{ position: "absolute", inset: 0 }} />

          <div style={{ position: "absolute", top: 12, right: 12, display: "flex", flexDirection: "column", gap: 4, background: "var(--white)", borderRadius: "var(--radius-md)", boxShadow: "var(--shadow-sm)", padding: 4, zIndex: 10 }}>
            <IconButton label="Zoom in" size="sm" onClick={() => zoomBy(1.25)}>
              <Icon name="zoom-in" size={16} />
            </IconButton>
            <IconButton label="Zoom out" size="sm" onClick={() => zoomBy(0.8)}>
              <Icon name="zoom-out" size={16} />
            </IconButton>
            <IconButton label="Fit to screen" size="sm" onClick={fitView}>
              <Icon name="maximize" size={16} />
            </IconButton>
          </div>

          {hoverTip && (
            <div
              style={{
                position: "absolute",
                left: hoverTip.x,
                top: hoverTip.y,
                transform: "translate(-50%,-100%)",
                background: "var(--ink-black)",
                color: "#fff",
                padding: "8px 10px",
                borderRadius: "var(--radius-sm)",
                fontSize: 11,
                whiteSpace: "nowrap",
                pointerEvents: "none",
                zIndex: 20,
              }}
            >
              {hoverTip.text}
            </div>
          )}
        </div>
      </div>

      {(selected || selectedEdge) && (
        <div style={{ width: 380, borderLeft: "1px solid var(--border-default)", background: "#fff", padding: 20, flexShrink: 0, overflowY: "auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 14 }}>
            <div style={{ fontSize: "var(--text-lg)", fontWeight: 700 }}>
              {selected ? selected.label : `${nodeById.get(selectedEdge!.source_node_id)?.label ?? ""} ↔ ${nodeById.get(selectedEdge!.target_node_id)?.label ?? ""}`}
            </div>
            <span onClick={() => setSelection(null)} style={{ cursor: "pointer", color: "var(--text-secondary)" }}>
              <Icon name="x" />
            </span>
          </div>

          {selected && (
            <>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
                {selected.watchlist_flags.length > 0 && (
                  <Badge tone="sanctions" icon="◆" size="sm">
                    {selected.watchlist_flags.join(", ")}
                  </Badge>
                )}
                {Array.from(nodePatternIds.get(selected.node_id) ?? []).map((pid) => {
                  const p = patterns.find((pp) => pp.pattern_id === pid);
                  if (!p) return null;
                  return (
                    <Badge key={pid} tone="neutral" icon={<span style={{ color: PATTERN_COLOR[p.pattern_type] }}>{PATTERN_ICON[p.pattern_type]}</span>} size="sm">
                      {PATTERN_LABEL[p.pattern_type] ?? p.pattern_type}
                    </Badge>
                  );
                })}
              </div>
              <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: "4px 0 16px" }}>{`Hop ${selected.hop}`}</div>

              <div style={{ background: "var(--grey-50)", border: "1px solid var(--border-default)", borderRadius: "var(--radius-md)", padding: 14, marginBottom: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                  <span style={{ fontSize: "var(--text-sm)", fontWeight: 700 }}>Risk Level</span>
                  {selectedNodeInfo && (
                    <Badge tone={RISK_LEVEL_TONE[selectedNodeInfo.level]} size="sm">
                      {selectedNodeInfo.level}
                    </Badge>
                  )}
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: selectedNodeInfo?.breakdown ? 8 : 0 }}>
                  <span style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>Risk Score</span>
                  <span style={{ fontSize: "var(--text-xl)", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
                    {selectedNodeInfo ? Math.round(selectedNodeInfo.score) : "—"}
                  </span>
                </div>
                {selectedNodeInfo?.breakdown && (
                  <>
                    {selectedNodeInfo.breakdown.contribution !== selectedNodeInfo.breakdown.entity_score && (
                      <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginBottom: 8 }}>
                        Network contribution: <strong>{Math.round(selectedNodeInfo.breakdown.contribution)}</strong>
                        {selectedNodeInfo.breakdown.decay_exempt ? " (no hop decay — hard flag/pattern exempt)" : ` (hop ${selectedNodeInfo.breakdown.hop} decay ×${selectedNodeInfo.breakdown.decay_factor.toFixed(2)})`}
                      </div>
                    )}
                    {selectedNodeInfo.breakdown.signals.length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 10 }}>
                        <span style={{ fontSize: "var(--text-2xs)", fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "var(--tracking-wide)" }}>How this score was reached</span>
                        {selectedNodeInfo.breakdown.signals.map((s, i) => (
                          <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: "var(--text-xs)", color: "var(--grey-700)" }}>
                            <span>{s.signal.replace(/_/g, " ")}</span>
                            <span style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>+{Math.round(s.points)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
                {selectedNodeInfo && (
                  <div style={{ fontSize: "var(--text-xs)", color: "var(--grey-700)", lineHeight: "var(--leading-relaxed)", paddingTop: 8, borderTop: "1px solid var(--border-default)" }}>
                    {selectedNodeInfo.narrative}
                  </div>
                )}
              </div>

              {detailsByNodeId[selected.node_id]?.enrichment && (
                <>
                  <div style={{ fontSize: "var(--text-sm)", fontWeight: 700, marginBottom: 8 }}>KYC / Screening</div>
                  <div style={{ fontSize: "var(--text-sm)", color: "var(--grey-700)", marginBottom: 16 }}>
                    {detailsByNodeId[selected.node_id].enrichment!.kyc_status ?? "Not on file"}
                    {detailsByNodeId[selected.node_id].enrichment!.sanctions_flag && " · Sanctions match"}
                    {detailsByNodeId[selected.node_id].enrichment!.pep_flag && " · PEP"}
                  </div>
                </>
              )}

              {selected.entity_type === "PRIOR_CASE" ? (
                <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>Linkage to a prior case, not a transacting entity — no transactions to show.</div>
              ) : (
                <Button variant="secondary" size="sm" fullWidth onClick={() => setTxnDialogOpen(true)}>
                  View transactions to Subject
                </Button>
              )}
            </>
          )}

          {selectedEdge && selectedEdgeInfo && (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
                <Badge tone={RISK_LEVEL_TONE[selectedEdgeInfo.risk.level]} size="sm">
                  {selectedEdgeInfo.risk.level} Risk
                </Badge>
                <span style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>{selectedEdge.edge_kind.replace(/_/g, " ")}</span>
              </div>

              <div style={{ background: "var(--grey-50)", border: "1px solid var(--border-default)", borderRadius: "var(--radius-md)", padding: 14, marginBottom: 14 }}>
                <span style={{ fontSize: "var(--text-2xs)", fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "var(--tracking-wide)" }}>How this level was reached</span>
                <div style={{ display: "flex", flexDirection: "column", gap: 4, margin: "6px 0 10px" }}>
                  {selectedEdgeInfo.risk.reasons.map((r, i) => (
                    <div key={i} style={{ fontSize: "var(--text-xs)", color: "var(--grey-700)" }}>
                      • {r}
                    </div>
                  ))}
                </div>
                <div style={{ fontSize: "var(--text-xs)", color: "var(--grey-700)", lineHeight: "var(--leading-relaxed)", paddingTop: 8, borderTop: "1px solid var(--border-default)" }}>
                  {selectedEdgeInfo.narrative}
                </div>
              </div>

              {selectedEdgeInfo.correspondentLeg ? (
                <>
                  <div style={{ fontSize: "var(--text-sm)", fontWeight: 700, marginBottom: 8 }}>Correspondent Leg Details</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 16 }}>
                    <Row label="Originator" value={selectedEdgeInfo.correspondentLeg.originator_name} />
                    <Row label="Originator bank" value={`${selectedEdgeInfo.correspondentLeg.originator_bank_name ?? "—"} (${selectedEdgeInfo.correspondentLeg.originator_bank_country ?? "—"})`} />
                    <Row label="Beneficiary" value={selectedEdgeInfo.correspondentLeg.beneficiary_name} />
                    <Row label="Beneficiary bank" value={`${selectedEdgeInfo.correspondentLeg.beneficiary_bank_name ?? "—"} (${selectedEdgeInfo.correspondentLeg.beneficiary_bank_country ?? "—"})`} />
                    <Row label="Amount" value={`$${selectedEdgeInfo.correspondentLeg.amount_usd.toLocaleString()}`} />
                    <Row label="SWIFT message" value={selectedEdgeInfo.correspondentLeg.swift_message_type ?? "—"} />
                    <Row label="Date" value={selectedEdgeInfo.correspondentLeg.transaction_date} />
                    {selectedEdgeInfo.correspondentLeg.visibility_reason && (
                      <Row label="Visibility reason" value={selectedEdgeInfo.correspondentLeg.visibility_reason.replace(/_/g, " ")} />
                    )}
                  </div>
                  {selectedEdgeInfo.correspondentLeg.transaction_narrative && (
                    <div style={{ fontSize: "var(--text-xs)", color: "var(--grey-700)", marginBottom: 16 }}>
                      &ldquo;{selectedEdgeInfo.correspondentLeg.transaction_narrative}&rdquo;
                    </div>
                  )}
                </>
              ) : selectedEdgeInfo.priorCaseNode ? (
                <>
                  <div style={{ fontSize: "var(--text-sm)", fontWeight: 700, marginBottom: 8 }}>Prior Case Link Details</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 16 }}>
                    <Row label="Prior case" value={selectedEdgeInfo.priorCaseNode.label} />
                    <Row label="Contribution points" value={String(Math.round(selectedEdgeInfo.priorCaseNode.risk_score ?? 0))} />
                  </div>
                  <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginBottom: 16 }}>
                    Not a transaction — a recency-decayed score from the prior case&rsquo;s disposition, feeding directly into this entity&rsquo;s Level 1
                    entity score. No transaction count or dollar amount applies here.
                  </div>
                </>
              ) : (
                <>
                  <div style={{ fontSize: "var(--text-sm)", fontWeight: 700, marginBottom: 8 }}>Edge Details</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 16 }}>
                    <Row label="Transaction count" value={String(selectedEdgeInfo.stats.txnCount)} />
                    <Row label="Total amount" value={`$${selectedEdgeInfo.stats.totalUsd.toLocaleString()}`} />
                    <Row label={`Debit (out of ${selectedEdgeInfo.stats.ownerLabel})`} value={`${selectedEdgeInfo.stats.debitCount} txn · $${selectedEdgeInfo.stats.debitUsd.toLocaleString()}`} />
                    <Row label={`Credit (into ${selectedEdgeInfo.stats.ownerLabel})`} value={`${selectedEdgeInfo.stats.creditCount} txn · $${selectedEdgeInfo.stats.creditUsd.toLocaleString()}`} />
                    {selectedEdgeInfo.stats.dateRange && <Row label="Date range" value={`${selectedEdgeInfo.stats.dateRange[0]} → ${selectedEdgeInfo.stats.dateRange[1]}`} />}
                  </div>

                  <Button variant="secondary" size="sm" fullWidth onClick={() => setTxnDialogOpen(true)}>
                    View transactions on this edge
                  </Button>
                </>
              )}
            </>
          )}
        </div>
      )}

      {(selected || selectedEdge) && subjectNode && (
        <Dialog
          open={txnDialogOpen}
          title={selectedEdge ? "Transactions on this edge" : selected!.node_id === subjectNode.node_id ? "All transactions" : `Transactions linking Subject ↔ ${selected!.label}`}
          onClose={() => setTxnDialogOpen(false)}
          footer={
            <Button variant="secondary" size="sm" onClick={() => setTxnDialogOpen(false)}>
              Close
            </Button>
          }
        >
          {dialogLegs.length === 0 && <div style={{ fontSize: "var(--text-sm)" }}>No transactions found on this path.</div>}
          <div style={{ display: "flex", flexDirection: "column", gap: 18, maxHeight: "55vh", overflowY: "auto" }}>
            {dialogLegs.map(({ edge: e, isDirect }, legIndex) => {
              const meta = edgeInfo.get(e.edge_id);
              const sourceLabel = nodeById.get(e.source_node_id)?.label ?? e.source_node_id;
              const targetLabel = nodeById.get(e.target_node_id)?.label ?? e.target_node_id;
              return (
                <div key={e.edge_id}>
                  <div style={{ fontSize: "var(--text-xs)", fontWeight: 700, color: "var(--text-secondary)", marginBottom: 6, textTransform: "uppercase", letterSpacing: "var(--tracking-wide)" }}>
                    {dialogLegs.length > 1 ? `Leg ${legIndex + 1} · ` : ""}
                    {isDirect ? "Direct" : "Indirect"} · {sourceLabel} → {targetLabel}
                  </div>
                  {meta?.correspondentLeg && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                        padding: "8px 10px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--grey-50)",
                        border: "1px dashed #0E5C87",
                      }}
                    >
                      <div style={{ fontSize: "var(--text-xs)" }}>
                        <div style={{ fontWeight: 600 }}>{meta.correspondentLeg.transaction_date} · Correspondent leg (no direct transaction row)</div>
                        <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>
                          {meta.correspondentLeg.originator_name} → {meta.correspondentLeg.beneficiary_name}
                        </div>
                      </div>
                      <span style={{ fontSize: "var(--text-sm)", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
                        ${meta.correspondentLeg.amount_usd.toLocaleString()}
                      </span>
                    </div>
                  )}
                  {!meta?.correspondentLeg && (meta?.stats.txns ?? []).length === 0 && <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>No underlying transactions.</div>}
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {(meta?.stats.txns ?? []).map((t) => {
                      const flags = riskFlagsForTxn(t);
                      const inbound = t.debit_credit_indicator === "C";
                      return (
                        <div
                          key={t.transaction_id}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 10,
                            padding: "8px 10px",
                            borderRadius: "var(--radius-sm)",
                            background: "var(--grey-50)",
                            border: flags.length ? "1px solid var(--risk-edd-border)" : "1px solid var(--border-default)",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <Icon name={inbound ? "arrow-down-left" : "arrow-up-right"} size={14} color={inbound ? "var(--risk-dismiss)" : "var(--grey-600)"} />
                            <div>
                              <div style={{ fontSize: "var(--text-xs)", fontWeight: 600 }}>
                                {t.transaction_date} · {t.cpy_name}
                              </div>
                              <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)" }}>
                                {t.transaction_type} · {t.transaction_channel}
                              </div>
                            </div>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            {flags.map((f) => (
                              <Tag key={f} tone={f === "Pattern" || f === "FATF Blacklist" ? "brand" : "neutral"}>
                                {f}
                              </Tag>
                            ))}
                            <span style={{ fontSize: "var(--text-sm)", fontWeight: 700, fontVariantNumeric: "tabular-nums", minWidth: 90, textAlign: "right" }}>
                              {inbound ? "+" : "−"}${t.amount_usd.toLocaleString()}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </Dialog>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", fontSize: "var(--text-xs)" }}>
      <span style={{ color: "var(--text-secondary)" }}>{label}</span>
      <span style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{value}</span>
    </div>
  );
}
