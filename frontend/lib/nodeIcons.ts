/**
 * Cytoscape draws to <canvas>, so node icons have to be real image data (a data
 * URI), not live React components — these render the exact react-icons glyphs
 * (MdOutlineCorporateFare / GrUserManager / HiClipboardDocumentList) to static SVG
 * markup once per (kind, color) pair and hand that to Cytoscape's background-image.
 * "subject" is not its own icon — the subject reuses the individual/corporate glyph
 * for whichever entity type it actually is (see subjectIconKind below); it's
 * distinguished by styling (red border + muted-red fill) in NetworkGraphView, not a
 * different icon.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { IconType } from "react-icons";
import { MdOutlineCorporateFare } from "react-icons/md";
import { GrUserManager } from "react-icons/gr";
import { HiClipboardDocumentList } from "react-icons/hi2";

export type NodeIconKind = "individual" | "corporate" | "prior-case";

const ICON_COMPONENT: Record<NodeIconKind, IconType> = {
  individual: GrUserManager,
  corporate: MdOutlineCorporateFare,
  "prior-case": HiClipboardDocumentList,
};

/** Maps a Customer/CanonicalEntity's raw entity_type string to the icon kind used
 * for both counterparty nodes and the subject node (subject has no entity_type of
 * its own on the graph node, so callers resolve it from the Customer record). */
export function iconKindForEntityType(rawEntityType: string | null | undefined): "individual" | "corporate" {
  return (rawEntityType ?? "").toLowerCase() === "individual" ? "individual" : "corporate";
}

const cache = new Map<string, string>();

export function nodeIconDataUri(kind: NodeIconKind, color: string): string {
  const cacheKey = `${kind}:${color}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const svg = renderToStaticMarkup(createElement(ICON_COMPONENT[kind], { color, size: 24 }));
  const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  cache.set(cacheKey, dataUri);
  return dataUri;
}
