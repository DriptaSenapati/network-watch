const TYPE_COLOR: Record<string, string> = {
  individual: "var(--grey-600)",
  corporate: "var(--brand-red)",
  "prior-case": "var(--risk-edd)",
  subject: "var(--brand-red)",
};

/**
 * Network graph entity node — visual encoding for the Network tab canvas.
 * Size scales with `riskScore`; a violet ring indicates a watchlist/PEP/sanctions flag.
 */
export function EntityNode({
  name,
  entityType = "corporate",
  riskScore = 30,
  flagged = false,
  isSubject = false,
  size,
}: {
  name: string;
  entityType?: string;
  riskScore?: number;
  flagged?: boolean;
  isSubject?: boolean;
  size?: number;
}) {
  const dim = size ?? (isSubject ? 88 : 40 + Math.round((riskScore / 100) * 32));
  const ringColor = flagged ? "var(--risk-sanctions)" : TYPE_COLOR[entityType] ?? TYPE_COLOR.corporate;
  return (
    <div style={{ display: "inline-flex", flexDirection: "column", alignItems: "center", gap: 6, width: dim + 20 }}>
      <div
        style={{
          width: dim,
          height: dim,
          borderRadius: "50%",
          background: isSubject ? "var(--brand-red-tint)" : "var(--white)",
          border: `${isSubject ? 3 : flagged ? 2.5 : 2}px solid ${ringColor}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontWeight: 700,
          fontSize: dim * 0.32,
          color: "var(--ink-black)",
          boxShadow: "var(--shadow-sm)",
          position: "relative",
          flexShrink: 0,
        }}
      >
        {name.split(" ").map((w) => w[0]).slice(0, 2).join("").toUpperCase()}
        {flagged && (
          <span
            style={{
              position: "absolute",
              top: -4,
              right: -4,
              width: 16,
              height: 16,
              borderRadius: "50%",
              background: "var(--risk-sanctions)",
              color: "#fff",
              fontSize: 10,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            ◆
          </span>
        )}
      </div>
      <div
        style={{
          fontSize: "var(--text-xs)",
          fontWeight: 600,
          textAlign: "center",
          color: "var(--ink-black)",
          maxWidth: dim + 40,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {name}
      </div>
    </div>
  );
}
