import { ReactNode } from "react";

/**
 * Assistant chat bubble — always visually distinct from investigator-authored
 * notes (assistant avatar + subtle tint) so AI content is never mistaken for
 * human case notes. Supports inline rich content via `children` (score chips,
 * mini tables, "View on Graph" links) alongside plain text.
 */
export function ChatBubble({ from = "assistant", children }: { from?: "assistant" | "user"; children: ReactNode }) {
  const isUser = from === "user";
  return (
    <div style={{ display: "flex", gap: 8, flexDirection: isUser ? "row-reverse" : "row" }}>
      {!isUser && (
        <div
          style={{
            width: 26,
            height: 26,
            borderRadius: "50%",
            background: "var(--ink-black)",
            color: "#fff",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: 12,
            fontWeight: 700,
            flexShrink: 0,
          }}
        >
          AI
        </div>
      )}
      <div
        style={{
          maxWidth: "78%",
          padding: "10px 14px",
          borderRadius: "var(--radius-lg)",
          background: isUser ? "var(--brand-red)" : "var(--grey-100)",
          color: isUser ? "#fff" : "var(--ink-black)",
          fontSize: "var(--text-base)",
          lineHeight: "var(--leading-normal)",
          border: isUser ? "none" : "1px solid var(--border-default)",
        }}
      >
        {!isUser && (
          <div
            style={{
              fontSize: "var(--text-2xs)",
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: "var(--tracking-wide)",
              color: "var(--text-secondary)",
              marginBottom: 4,
            }}
          >
            AI Assistant · AI-generated
          </div>
        )}
        {children}
      </div>
    </div>
  );
}
