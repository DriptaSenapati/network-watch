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
} from "@/lib/db/types";
import {
  riskLevelForNode,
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

// AI-flagged ring color, by llm_risk_level — a thin ring around the node's icon,
// additive on top of pattern/watchlist icon coloring, never replacing it. Distinct
// from PATTERN_COLOR and HEX.sanctions so the two signals (pattern membership vs.
// the AI decision engine's own judgment) never visually collide.
const LLM_RISK_RING_COLOR: Record<string, string> = {
  High: "#7A2E90",
  Medium: "#B8720A",
  Low: "#5B8DBE",
};

const LEVEL_SIZE_BONUS: Record<RiskLevel, number> = { Critical: 30, High: 22, Medium: 10, Low: 0 };

// A double-click never reveals more than this many individual nodes at once — past
// this, the rest collapse into one "+N" club node so a high-fan-out node (a large
// supernode, or a hop with many candidates) can't flood the canvas. The club's own
// double-click opens a transaction list instead of expanding further.
const TOP_N_CAP = 9;

type SyntheticNode = {
  id: string;
  label: string;
  kind: "member" | "club";
  parentId: string;
  parentHop: number;
  txns: TransactionRecord[];
  totalUsd: number;
};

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
  subjectCustomerType,
  initialPatternId,
}: {
  nodes: GraphNodeRecord[];
  edges: GraphEdgeRecord[];
  patterns: PatternRecord[];
  detailsByNodeId: Record<string, NodeDetail>;
  transactionsById: Record<string, TransactionRecord>;
  correspondentByTxnId: Record<string, CorrespondentTransactionRecord>;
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

  // Default rendering frontier is hop<=2, same as before deep expansion existed —
  // hop 3+ nodes (only created when a hop-2+ node was itself risky, or explicitly
  // expanded — see build.py::_expand_deep_network) start hidden and are revealed
  // progressively by double-clicking, never fetched again (the API already
  // returned the full graph in one response, same "no refetch on expand" contract
  // Tier-2 supernode expansion already relies on).
  const [revealedNodeIds, setRevealedNodeIds] = useState<Set<string>>(
    () => new Set(nodes.filter((n) => n.hop <= 2).map((n) => n.node_id)),
  );
  const revealedRef = useRef(revealedNodeIds);
  useEffect(() => {
    revealedRef.current = revealedNodeIds;
  }, [revealedNodeIds]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.node_id, n])), [nodes]);
  const subjectNode = useMemo(() => nodes.find((n) => n.entity_type === "SUBJECT"), [nodes]);

  // A node has "hidden risk" if has_deeper_risk is true and at least one of its own
  // edges leads to a node not currently revealed — i.e. there's an unexplored risky
  // trail past this exact node, not just somewhere in the graph. Recomputed as
  // nodes get revealed, so a node stops signaling this once its own risky branch has
  // actually been opened up.
  const hiddenRiskByNodeId = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const n of nodes) {
      if (!revealedNodeIds.has(n.node_id) || !n.has_deeper_risk) {
        map.set(n.node_id, false);
        continue;
      }
      const hasHiddenNeighbor = edges.some(
        (e) =>
          (e.source_node_id === n.node_id && !revealedNodeIds.has(e.target_node_id)) ||
          (e.target_node_id === n.node_id && !revealedNodeIds.has(e.source_node_id)),
      );
      map.set(n.node_id, hasHiddenNeighbor);
    }
    return map;
  }, [nodes, edges, revealedNodeIds]);
  const hiddenRiskRef = useRef(hiddenRiskByNodeId);
  useEffect(() => {
    hiddenRiskRef.current = hiddenRiskByNodeId;
  }, [hiddenRiskByNodeId]);

  // Every non-prior-case-link edge touching each real node, for hop-reveal
  // candidate lookups. `nodes`/`edges` are stable for the lifetime of one mount
  // (a full remount happens on case navigation), so this — and the
  // neighborCandidates function below that closes over it — is safe to reference
  // directly from the mount effect's event handlers without going stale.
  const neighborEdgesByNode = useMemo(() => {
    const map = new Map<string, GraphEdgeRecord[]>();
    for (const e of edges) {
      if (e.edge_kind === "PRIOR_CASE_LINK") continue;
      if (!map.has(e.source_node_id)) map.set(e.source_node_id, []);
      map.get(e.source_node_id)!.push(e);
      if (!map.has(e.target_node_id)) map.set(e.target_node_id, []);
      map.get(e.target_node_id)!.push(e);
    }
    return map;
  }, [edges]);

  // Not-yet-revealed direct neighbors of a real node, sorted by aggregate edge
  // value descending. isRiskPath = true means this specific neighbor is itself
  // risky or is an ancestor of a risky node further out — i.e. it's the neighbor
  // to follow to chase the amber blink.
  function neighborCandidates(nodeId: string, revealed: Set<string>) {
    const byNeighbor = new Map<string, { neighborId: string; valueUsd: number; isRiskPath: boolean; edgeIds: string[] }>();
    for (const e of neighborEdgesByNode.get(nodeId) ?? []) {
      const otherId = e.source_node_id === nodeId ? e.target_node_id : e.source_node_id;
      if (revealed.has(otherId)) continue;
      const other = nodeById.get(otherId);
      if (!other) continue;
      const existing = byNeighbor.get(otherId);
      if (existing) {
        existing.valueUsd += e.total_amount_usd;
        existing.edgeIds.push(e.edge_id);
      } else {
        byNeighbor.set(otherId, {
          neighborId: otherId,
          valueUsd: e.total_amount_usd,
          isRiskPath: other.is_risky || other.has_deeper_risk,
          edgeIds: [e.edge_id],
        });
      }
    }
    return Array.from(byNeighbor.values()).sort((a, b) => b.valueUsd - a.valueUsd);
  }

  // A supernode has no per-entity graph nodes of its own to reveal (that's the
  // whole point of collapsing it) — but it DOES already carry every underlying
  // transaction on its one aggregate edge. Grouping those by raw counterparty name
  // is enough to expand it into individual (synthetic, display-only — never
  // persisted, never real GraphNode rows) member nodes on demand, without any
  // backend round-trip.
  const supernodeMemberGroups = useMemo(() => {
    const map = new Map<string, Map<string, TransactionRecord[]>>();
    for (const n of nodes) {
      if (!n.is_supernode) continue;
      const groups = new Map<string, TransactionRecord[]>();
      for (const e of edges) {
        if (e.source_node_id !== n.node_id && e.target_node_id !== n.node_id) continue;
        for (const tid of e.transaction_ids) {
          const t = transactionsById[tid];
          if (!t) continue;
          if (!groups.has(t.cpy_name)) groups.set(t.cpy_name, []);
          groups.get(t.cpy_name)!.push(t);
        }
      }
      map.set(n.node_id, groups);
    }
    return map;
  }, [nodes, edges, transactionsById]);

  const [expandedSupernodeIds, setExpandedSupernodeIds] = useState<Set<string>>(new Set());
  const expandedSupernodeRef = useRef(expandedSupernodeIds);
  useEffect(() => {
    expandedSupernodeRef.current = expandedSupernodeIds;
  }, [expandedSupernodeIds]);

  // Per real (non-supernode) node the user has double-clicked at least once:
  // "risk-only" = an amber-blinking node whose risky neighbor(s) were revealed but
  // its other (non-risk) neighbors are still deliberately deferred; "full" = every
  // candidate has now either been revealed or clubbed into a "+N" overflow node.
  // Absent = never interacted with.
  const [nodeExpansionStage, setNodeExpansionStage] = useState<Map<string, "risk-only" | "full">>(new Map());
  const nodeExpansionStageRef = useRef(nodeExpansionStage);
  useEffect(() => {
    nodeExpansionStageRef.current = nodeExpansionStage;
  }, [nodeExpansionStage]);

  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3000);
    return () => clearTimeout(t);
  }, [toast]);

  const [selectedSynthetic, setSelectedSynthetic] = useState<SyntheticNode | null>(null);
  const [clubDialog, setClubDialog] = useState<{ label: string; txns: TransactionRecord[] } | null>(null);

  // Set right before a reveal/expand state update so the resync effect below knows
  // which node to keep centered — read once, then cleared. Not used for pure
  // detail/toast interactions, which never touch the Cytoscape element set.
  const pendingExpandAnchorRef = useRef<string | null>(null);
  // The mount effect's own cytoscape({...layout}) call already lays out the
  // initial graph; this skips a redundant duplicate full layout on this effect's
  // first firing (which always happens once right after mount).
  const isFirstSyncRef = useRef(true);
  // Manual double-tap tracking (see the "tap" node handler below) — used instead
  // of Cytoscape's own 'dbltap' event, whose built-in timing/pixel-tolerance
  // gesture detection doesn't fire reliably for every double-click in practice.
  const lastNodeTapRef = useRef<{ id: string; time: number } | null>(null);

  // Every synthetic (display-only, never persisted) node currently shown: capped
  // top-N supernode members + their overflow club, and any hop-reveal overflow
  // club for a real node whose expansion has reached the "full" stage. One shared
  // map drives rendering, hover, click-detail, and the club's own double-click —
  // so both expansion paths (supernode and hop-reveal) get identical treatment.
  const syntheticNodesById = useMemo(() => {
    const map = new Map<string, SyntheticNode>();

    for (const n of nodes) {
      if (!n.is_supernode || !expandedSupernodeIds.has(n.node_id)) continue;
      const groups = supernodeMemberGroups.get(n.node_id);
      if (!groups) continue;
      const entries = Array.from(groups.entries())
        .map(([cpyName, txns]) => ({ cpyName, txns, totalUsd: txns.reduce((s, t) => s + t.amount_usd, 0) }))
        .sort((a, b) => b.totalUsd - a.totalUsd);
      const shown = entries.slice(0, TOP_N_CAP);
      const overflow = entries.slice(TOP_N_CAP);
      for (const entry of shown) {
        const id = `SN::${n.node_id}::${entry.cpyName}`;
        map.set(id, { id, label: entry.cpyName, kind: "member", parentId: n.node_id, parentHop: n.hop, txns: entry.txns, totalUsd: entry.totalUsd });
      }
      if (overflow.length > 0) {
        const txns = overflow.flatMap((e) => e.txns);
        const id = `CLUB::${n.node_id}`;
        map.set(id, {
          id, label: `+${overflow.length} more counterparties`, kind: "club", parentId: n.node_id, parentHop: n.hop,
          txns, totalUsd: txns.reduce((s, t) => s + t.amount_usd, 0),
        });
      }
    }

    for (const [parentId, stage] of nodeExpansionStage) {
      if (stage !== "full") continue;
      const leftover = neighborCandidates(parentId, revealedNodeIds);
      if (leftover.length === 0) continue;
      const parent = nodeById.get(parentId);
      const txns = leftover.flatMap((c) =>
        c.edgeIds.flatMap((eid) => {
          const edge = edges.find((e) => e.edge_id === eid);
          return edge ? edge.transaction_ids.map((tid) => transactionsById[tid]).filter((t): t is TransactionRecord => !!t) : [];
        }),
      );
      const id = `CLUB::${parentId}`;
      map.set(id, {
        id, label: `+${leftover.length} more connection${leftover.length === 1 ? "" : "s"}`, kind: "club",
        parentId, parentHop: parent?.hop ?? 0, txns, totalUsd: txns.reduce((s, t) => s + t.amount_usd, 0),
      });
    }

    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, edges, expandedSupernodeIds, supernodeMemberGroups, nodeExpansionStage, revealedNodeIds, nodeById, transactionsById]);
  const syntheticRef = useRef(syntheticNodesById);
  useEffect(() => {
    syntheticRef.current = syntheticNodesById;
  }, [syntheticNodesById]);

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
    const map = new Map<string, { level: RiskLevel; hardFlagged: boolean; narrative: string }>();
    for (const n of nodes) {
      const hardFlagged = n.watchlist_flags.includes("SANCTIONS");
      const level = riskLevelForNode(n);
      const patternLabels = Array.from(nodePatternIds.get(n.node_id) ?? [])
        .map((pid) => PATTERN_LABEL[patterns.find((p) => p.pattern_id === pid)?.pattern_type ?? ""])
        .filter((x): x is string => !!x);
      const narrative = buildNodeNarrative(n, patternLabels);
      map.set(n.node_id, { level, hardFlagged, narrative });
    }
    return map;
  }, [nodes, nodePatternIds, patterns]);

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
        // Not backed by any transaction — this is factual case-history context
        // (which prior case, what disposition, how recent), never a txn count or a
        // dollar amount. Showing 0/$0 here would misreport it.
        const priorCaseNode = nodeById.get(e.target_node_id);
        const risk = computeEdgeRisk(e, { txns: [], txnCount: 0, totalUsd: 0, debitCount: 0, debitUsd: 0, creditCount: 0, creditUsd: 0, dateRange: null, ownerLabel, counterpartyLabel }, patterns, (t) => PATTERN_COLOR[t] ?? HEX.sanctions);
        const narrative = priorCaseNode
          ? buildNodeNarrative(priorCaseNode, [])
          : "Prior-case linkage — case history context, not a transaction flow.";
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
      if (!revealedNodeIds.has(n.node_id)) continue;
      const info = nodeInfo.get(n.node_id)!;
      const patternIdsForNode = Array.from(nodePatternIds.get(n.node_id) ?? []);
      const isSubject = n.entity_type === "SUBJECT";
      const isPriorCase = n.entity_type === "PRIOR_CASE";
      const isSupernode = n.is_supernode;
      const size = isSupernode ? 64 : isSubject ? 76 : 34 + LEVEL_SIZE_BONUS[info.level];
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

      // AI-flagged ring — a thin colored ring around the icon, additive on top of
      // the icon's own color (pattern/watchlist/subject), never replacing it. This
      // is the only place llm_risk_level shows up on a node visually; supernodes
      // keep their own dashed box regardless (a collapsed group is never itself
      // AI-flagged — the entities inside it were, by definition, not worth flagging
      // individually, or they wouldn't have been collapsed).
      const llmRingColor = !isSupernode && n.llm_risk_level ? LLM_RISK_RING_COLOR[n.llm_risk_level] : null;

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
          borderColor: isSupernode ? HEX.grey400 : (llmRingColor ?? HEX.grey400),
          borderWidth: isSupernode ? 2 : (llmRingColor ? 3 : 0),
          borderStyle: isSupernode ? "dashed" : "solid",
          patternIds: patternIdsForNode,
          labelFontSize: 10,
        },
      });
    }
    for (const e of edges) {
      if (!revealedNodeIds.has(e.source_node_id) || !revealedNodeIds.has(e.target_node_id)) continue;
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
    // Synthetic nodes/edges (supernode members + either kind's "+N" overflow club)
    // — display-only, never persisted. hopOverride drives the concentric layout
    // below since these ids aren't in `nodeById`. A club renders slightly larger
    // with a dashed border so it visually reads as "more behind this," distinct
    // from an individual member.
    for (const sn of syntheticNodesById.values()) {
      if (!revealedNodeIds.has(sn.parentId)) continue;
      const isClub = sn.kind === "club";
      els.push({
        data: {
          id: sn.id,
          kind: "node",
          label: sn.label,
          shape: isClub ? "round-rectangle" : "ellipse",
          icon: isClub ? "" : nodeIconDataUri("individual", HEX.grey400),
          iconScale: "80%",
          size: isClub ? 30 : 22,
          fill: HEX.white,
          bgOpacity: isClub ? 1 : 0,
          borderColor: HEX.grey400,
          borderWidth: isClub ? 2 : 0,
          borderStyle: isClub ? "dashed" : "solid",
          patternIds: [],
          labelFontSize: 8,
          hopOverride: sn.parentHop + 1,
        },
      });
      els.push({
        data: {
          id: `${sn.id}::EDGE`,
          kind: "edge",
          source: sn.parentId,
          target: sn.id,
          width: 1,
          color: HEX.grey400,
          lineStyle: "dotted",
          targetArrow: "none",
          sourceArrow: "none",
          patternIds: [],
        },
      });
    }
    return els;
  }, [
    nodes, edges, nodeInfo, edgeInfo, nodePatternIds, patterns, detailsByNodeId, maxTxnCount, subjectKind,
    revealedNodeIds, syntheticNodesById,
  ]);

  // Double-click-on-a-node handling, factored out of the tap handler below and
  // driven entirely by refs (never a directly-closed-over state value) so it's
  // always correct regardless of when its enclosing event handler closure was
  // captured — the mount effect below registers Cytoscape listeners exactly once,
  // so anything they read that isn't a ref would otherwise silently stay frozen at
  // its first-render value forever. Three cases: (1) a supernode toggles its
  // (capped, top-value) member nodes open/closed; (2) a "+N" club — supernode
  // overflow or hop-reveal overflow — opens a transaction list instead of
  // expanding further, since it's already the deliberately-collapsed tail end;
  // (3) a real node reveals its own not-yet-revealed neighbors, capped at
  // TOP_N_CAP by value, clubbing the rest — except when the node is
  // amber-blinking, where the *first* click reveals only the neighbor(s) on the
  // path to the known hidden risk (never clubbing the uninvolved ones on that same
  // click); a second click on the same node then reveals/clubs whatever's left. A
  // click that finds nothing left to reveal toasts instead of silently doing
  // nothing.
  function handleNodeExpand(id: string) {
    const synthetic = syntheticRef.current.get(id);
    if (synthetic) {
      if (synthetic.kind === "club") setClubDialog({ label: synthetic.label, txns: synthetic.txns });
      return;
    }

    const node = nodeById.get(id);
    if (node?.is_supernode) {
      const opening = !expandedSupernodeRef.current.has(id);
      if (opening) pendingExpandAnchorRef.current = id;
      setExpandedSupernodeIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      return;
    }

    const candidates = neighborCandidates(id, revealedRef.current);
    if (candidates.length === 0) {
      setToast(`No further connections found for "${node?.label ?? id}".`);
      return;
    }

    const stage = nodeExpansionStageRef.current.get(id);
    const isBlinking = hiddenRiskRef.current.get(id) === true;
    let toReveal: string[];
    let nextStage: "risk-only" | "full";

    if (!stage && isBlinking) {
      const riskPath = candidates.filter((c) => c.isRiskPath).map((c) => c.neighborId);
      toReveal = riskPath.length > 0 ? riskPath : candidates.slice(0, TOP_N_CAP).map((c) => c.neighborId);
      nextStage = toReveal.length < candidates.length ? "risk-only" : "full";
    } else {
      toReveal = candidates.slice(0, TOP_N_CAP).map((c) => c.neighborId);
      nextStage = "full";
    }

    pendingExpandAnchorRef.current = id;
    setRevealedNodeIds((prev) => {
      const next = new Set(prev);
      toReveal.forEach((nid) => next.add(nid));
      return next;
    });
    setNodeExpansionStage((prev) => new Map(prev).set(id, nextStage));
  }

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
            "font-size": "data(labelFontSize)",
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
        concentric: (node: cytoscape.NodeSingular) =>
          100 - (nodeById.get(node.id())?.hop ?? (node.data("hopOverride") as number | undefined) ?? 4) * 10,
        levelWidth: () => 1,
        minNodeSpacing: 45,
        animate: false,
        fit: true,
        padding: 48,
      } as cytoscape.LayoutOptions,
    });
    cyRef.current = cy;

    cy.on("tap", "node", (evt: EventObject) => {
      const id = evt.target.id();

      // Manual double-tap detection, independent of Cytoscape's own built-in
      // 'dbltap' gesture (kept below too, belt-and-braces) — both route through
      // the same handleNodeExpand, so whichever fires first wins and the other is
      // a no-op re-entry into the same logic.
      const now = Date.now();
      const last = lastNodeTapRef.current;
      lastNodeTapRef.current = { id, time: now };
      if (last && last.id === id && now - last.time < 400) {
        lastNodeTapRef.current = null;
        handleNodeExpand(id);
        return;
      }

      const synthetic = syntheticRef.current.get(id);
      if (synthetic) {
        setSelectedSynthetic(synthetic);
        setSelection(null);
        return;
      }
      setSelectedSynthetic(null);
      setSelection({ kind: "node", id });
    });
    cy.on("tap", "edge", (evt: EventObject) => {
      setSelectedSynthetic(null);
      setSelection({ kind: "edge", id: evt.target.id() });
    });
    cy.on("tap", (evt: EventObject) => {
      if (evt.target === cy) {
        setSelection(null);
        setSelectedSynthetic(null);
      }
    });
    // Double-click detection and its full expand/club/toast behavior live in
    // handleNodeExpand above and are driven entirely by the manual tap-timing
    // check inside the "tap" handler — deliberately NOT also wired to Cytoscape's
    // own 'dbltap' event, since both firing for the same physical double-click
    // would invoke handleNodeExpand twice in a row (revealing two batches at once
    // instead of one).
    cy.on("mouseover", "node", (evt: EventObject) => {
      const n = evt.target;
      const id = n.id();
      const synthetic = syntheticRef.current.get(id);
      if (synthetic) {
        const rp = toRendered(cy, n.position());
        const hint = synthetic.kind === "club" ? " · double-click to view" : " · low risk (collapsed, routine)";
        setHoverTip({
          x: rp.x, y: rp.y - n.data("size") / 2 - 10,
          text: `${synthetic.label} · ${synthetic.txns.length} txn(s) · $${synthetic.totalUsd.toLocaleString()}${hint}`,
        });
        return;
      }
      const info = nodeInfo.get(id);
      const rp = toRendered(cy, n.position());
      const hint = hiddenRiskRef.current.get(id) ? " · risk further out — double-click to expand" : "";
      setHoverTip({ x: rp.x, y: rp.y - n.data("size") / 2 - 10, text: `${n.data("label")} · ${info?.level ?? "—"} risk${hint}` });
    });
    cy.on("mouseout", "node", () => setHoverTip(null));
    cy.on("mouseover", "edge", (evt: EventObject) => {
      const e = evt.target;
      const info = edgeInfo.get(e.id());
      const rp = toRendered(cy, e.midpoint());
      const text = info?.priorCaseNode
        ? `${info.risk.level} risk · prior case link`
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

  // Re-syncs the live Cytoscape instance whenever the revealed/expanded/clubbed set
  // changes. The instance itself is created once above; this pushes the new
  // `elements` in and, unlike before, does NOT re-run a full-graph layout on every
  // change — that was the "flooding" a double-click used to cause (the whole graph
  // re-laying-out and zooming out to fit everything, every single click). Instead:
  // brand-new nodes are placed in a small circle around whichever node the user
  // just double-clicked (pendingExpandAnchorRef), every other node keeps its
  // current position untouched, and the camera scopes to just the anchor + its new
  // neighbors — "center that node and show its edges around it," not the whole
  // canvas. The very first firing (right after mount) is skipped entirely since
  // the mount effect's own initial layout already handled it.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;

    const anchor = pendingExpandAnchorRef.current;
    pendingExpandAnchorRef.current = null;

    const wasFirst = isFirstSyncRef.current;
    isFirstSyncRef.current = false;

    const prevNodeIds = new Set(cy.nodes().map((n) => n.id()));
    cy.json({ elements });
    if (wasFirst) return;

    if (!anchor) return;
    const anchorEle = cy.getElementById(anchor);
    if (!anchorEle.length) return;

    const newIds = elements
      .filter((el) => el.data.kind === "node" && !prevNodeIds.has(el.data.id as string))
      .map((el) => el.data.id as string);

    let scope = anchorEle;
    if (newIds.length > 0) {
      const center = anchorEle.position();
      const radius = 90;
      newIds.forEach((id, i) => {
        const angle = (2 * Math.PI * i) / newIds.length;
        const ele = cy.getElementById(id);
        if (ele.length) ele.position({ x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) });
        scope = scope.union(ele);
      });
    }
    cy.animate({ fit: { eles: scope, padding: 70 } }, { duration: 350 });
  }, [elements]);

  // Amber "blink" for a node with unexplored risk further along its own branch —
  // applied as a raw setInterval style toggle on just the affected node ids,
  // deliberately outside the elements/cy.json sync path above so it never triggers
  // a relayout. Skips the currently-selected node so it doesn't fight the
  // selection effect's own inline border styling.
  const blinkingNodeIds = useMemo(
    () =>
      nodes
        .filter((n) => n.node_id !== selection?.id && hiddenRiskByNodeId.get(n.node_id))
        .map((n) => n.node_id),
    [nodes, hiddenRiskByNodeId, selection],
  );
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || blinkingNodeIds.length === 0) return;
    const AMBER = HEX.edd;
    let on = false;
    const clear = () => {
      cy.batch(() => {
        for (const id of blinkingNodeIds) {
          const ele = cy.getElementById(id);
          if (ele && ele.length) ele.removeStyle("border-width border-color underlay-color underlay-opacity underlay-padding");
        }
      });
    };
    const tick = () => {
      on = !on;
      cy.batch(() => {
        for (const id of blinkingNodeIds) {
          const ele = cy.getElementById(id);
          if (!ele || !ele.length) continue;
          if (on) {
            ele.style({
              "border-width": 4,
              "border-color": AMBER,
              "underlay-color": AMBER,
              "underlay-opacity": 0.28,
              "underlay-padding": 6,
            });
          } else {
            ele.removeStyle("border-width border-color underlay-color underlay-opacity underlay-padding");
          }
        }
      });
    };
    const interval = setInterval(tick, 650);
    return () => {
      clearInterval(interval);
      clear();
    };
  }, [blinkingNodeIds]);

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
    <div style={{ display: "flex", height: "calc(100vh - 232px)", position: "relative" }}>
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
                border: `3px solid ${LLM_RISK_RING_COLOR.High}`,
                flexShrink: 0,
              }}
            />
            Flagged by the AI decision engine (ring)
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span
              style={{
                width: 14,
                height: 14,
                borderRadius: "50%",
                border: `3px solid ${HEX.edd}`,
                flexShrink: 0,
              }}
            />
            Blinking amber = risky trail beyond this node — double-click to expand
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
          <div style={{ fontSize: "var(--text-2xs)", color: "var(--text-secondary)", marginTop: 2 }}>
            Click any node or edge for full detail. Double-click a node to reveal its own further connections
            (top {TOP_N_CAP} by value; the rest club into a &ldquo;+N&rdquo; node — double-click that to view its
            transactions) — a supernode expands the same way (double-click again to collapse it), and a node blinking
            amber opens its risky connection first. A toast appears if nothing further exists to reveal.
          </div>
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

      {(selected || selectedEdge || selectedSynthetic) && (
        <div style={{ width: 380, borderLeft: "1px solid var(--border-default)", background: "#fff", padding: 20, flexShrink: 0, overflowY: "auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 14 }}>
            <div style={{ fontSize: "var(--text-lg)", fontWeight: 700 }}>
              {selected
                ? selected.label
                : selectedSynthetic
                ? selectedSynthetic.label
                : `${nodeById.get(selectedEdge!.source_node_id)?.label ?? ""} ↔ ${nodeById.get(selectedEdge!.target_node_id)?.label ?? ""}`}
            </div>
            <span
              onClick={() => {
                setSelection(null);
                setSelectedSynthetic(null);
              }}
              style={{ cursor: "pointer", color: "var(--text-secondary)" }}
            >
              <Icon name="x" />
            </span>
          </div>

          {selectedSynthetic && (
            <>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
                <Badge tone="neutral" size="sm">
                  {selectedSynthetic.kind === "club" ? "Collapsed group" : "Low risk (collapsed, routine)"}
                </Badge>
              </div>
              <div style={{ background: "var(--grey-50)", border: "1px solid var(--border-default)", borderRadius: "var(--radius-md)", padding: 14, marginBottom: 14 }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12 }}>
                  <Row label="Transaction count" value={String(selectedSynthetic.txns.length)} />
                  <Row label="Total amount" value={`$${selectedSynthetic.totalUsd.toLocaleString()}`} />
                </div>
                <div style={{ fontSize: "var(--text-xs)", color: "var(--grey-700)", lineHeight: "var(--leading-relaxed)", paddingTop: 8, borderTop: "1px solid var(--border-default)" }}>
                  {selectedSynthetic.kind === "club"
                    ? "Collapsed overflow beyond the top-value connections already shown, to keep the graph readable — never individually risk-scored."
                    : "One of the collapsed group's individual counterparties — not individually risk-scored (that's why it was collapsed)."}
                </div>
              </div>
              <Button variant="secondary" size="sm" fullWidth onClick={() => setClubDialog({ label: selectedSynthetic.label, txns: selectedSynthetic.txns })}>
                View transactions
              </Button>
            </>
          )}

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
                {selected.llm_risk_level && (
                  <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
                    <span
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: "50%",
                        background: LLM_RISK_RING_COLOR[selected.llm_risk_level],
                        flexShrink: 0,
                      }}
                    />
                    <span style={{ fontSize: "var(--text-xs)", fontWeight: 700, color: "var(--text-secondary)" }}>
                      Flagged by the AI decision engine
                    </span>
                  </div>
                )}
                {hiddenRiskByNodeId.get(selected.node_id) && (
                  <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
                    <span style={{ width: 10, height: 10, borderRadius: "50%", background: HEX.edd, flexShrink: 0 }} />
                    <span style={{ fontSize: "var(--text-xs)", fontWeight: 700, color: "var(--text-secondary)" }}>
                      A risky node sits further along this branch — double-click to expand
                    </span>
                  </div>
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
                    <Row
                      label="Linkage level"
                      value={selectedEdgeInfo.priorCaseNode.linkage_level === "network" ? "Cross-case (shared entity)" : "Same customer"}
                    />
                    {selectedEdgeInfo.priorCaseNode.llm_risk_level && (
                      <Row label="AI risk level" value={selectedEdgeInfo.priorCaseNode.llm_risk_level} />
                    )}
                  </div>
                  <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginBottom: 16 }}>
                    Not a transaction — factual case-history context (disposition, recency, which entity the link is
                    about) the AI Risk Decision Engine reasons over directly. No transaction count or dollar amount
                    applies here.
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
                    {(meta?.stats.txns ?? []).map((t) => (
                      <TxnRow key={t.transaction_id} t={t} />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </Dialog>
      )}

      {clubDialog && (
        <Dialog
          open
          title={clubDialog.label}
          onClose={() => setClubDialog(null)}
          footer={
            <Button variant="secondary" size="sm" onClick={() => setClubDialog(null)}>
              Close
            </Button>
          }
        >
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginBottom: 12 }}>
            {clubDialog.txns.length} transaction(s) · ${clubDialog.txns.reduce((s, t) => s + t.amount_usd, 0).toLocaleString()} total — collapsed to
            keep the graph readable, never individually risk-scored.
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: "55vh", overflowY: "auto" }}>
            {clubDialog.txns.length === 0 && <div style={{ fontSize: "var(--text-sm)" }}>No transactions found.</div>}
            {clubDialog.txns.map((t) => (
              <TxnRow key={t.transaction_id} t={t} />
            ))}
          </div>
        </Dialog>
      )}

      {toast && (
        <div
          style={{
            position: "absolute",
            bottom: 24,
            left: "50%",
            transform: "translateX(-50%)",
            background: "var(--ink-black)",
            color: "#fff",
            padding: "10px 16px",
            borderRadius: "var(--radius-md)",
            fontSize: "var(--text-sm)",
            fontWeight: 600,
            boxShadow: "var(--shadow-md, 0 4px 12px rgba(0,0,0,0.25))",
            zIndex: 30,
          }}
        >
          {toast}
        </div>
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

function TxnRow({ t }: { t: TransactionRecord }) {
  const flags = riskFlagsForTxn(t);
  const inbound = t.debit_credit_indicator === "C";
  return (
    <div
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
}
