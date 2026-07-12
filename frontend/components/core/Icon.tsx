import {
  Inbox,
  Search,
  BarChart2,
  X,
  Info,
  ChevronRight,
  ChevronDown,
  ExternalLink,
  ArrowUpRight,
  ArrowDownLeft,
  ArrowLeftRight,
  AlertTriangle,
  ZoomIn,
  ZoomOut,
  Maximize2,
  ShieldAlert,
  GitBranch,
  Share2,
  Flag,
  FileText,
  Users,
  Sparkles,
  type LucideProps,
} from "lucide-react";

const ICONS = {
  inbox: Inbox,
  search: Search,
  "bar-chart-2": BarChart2,
  x: X,
  info: Info,
  "chevron-right": ChevronRight,
  "chevron-down": ChevronDown,
  "external-link": ExternalLink,
  "arrow-up-right": ArrowUpRight,
  "arrow-down-left": ArrowDownLeft,
  "arrow-left-right": ArrowLeftRight,
  "alert-triangle": AlertTriangle,
  "zoom-in": ZoomIn,
  "zoom-out": ZoomOut,
  maximize: Maximize2,
  "shield-alert": ShieldAlert,
  "git-branch": GitBranch,
  "share-2": Share2,
  flag: Flag,
  "file-text": FileText,
  users: Users,
  sparkles: Sparkles,
} as const;

/**
 * Thin wrapper over lucide-react so the rest of the app can reference an icon
 * by the same string names the Claude Design source used (window.lucide.icons[name]),
 * without every call site importing individual lucide components.
 */
export function Icon({
  name,
  size = 18,
  color,
  strokeWidth = 1.75,
}: {
  name: keyof typeof ICONS;
  size?: number;
  color?: string;
  strokeWidth?: number;
}) {
  const Cmp = ICONS[name] as React.ComponentType<LucideProps>;
  if (!Cmp) return null;
  return <Cmp size={size} color={color ?? "currentColor"} strokeWidth={strokeWidth} />;
}
