"use client";

import { useEffect, useRef, useState } from "react";
import { gsap } from "gsap";
import { LuBrainCircuit } from "react-icons/lu";
import { Icon } from "@/components/core/Icon";
import { AssistantMarkdown } from "@/components/domain-graph/AssistantMarkdown";
import { ChatBubble } from "@/components/domain-graph/ChatBubble";

interface Message {
  from: "user" | "assistant";
  text: string;
}

/**
 * Floating AI assistant — a rounded bottom-right trigger button that opens a
 * compact chat panel above it, reachable from every case tab without losing
 * scroll position or navigating away. Deliberately unbranded (no product-name
 * chrome) — it's presented purely as "the AI assistant."
 */
export function AssistantWidget({ caseId }: { caseId: string }) {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);

  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Slow, subtle "alive" breathing ring — idle, not attention-grabbing.
  useEffect(() => {
    if (!buttonRef.current) return;
    const tween = gsap.to(buttonRef.current, {
      boxShadow: "0 0 0 10px rgba(219,0,17,0)",
      duration: 2.2,
      repeat: -1,
      yoyo: true,
      ease: "sine.inOut",
    });
    return () => {
      tween.kill();
    };
  }, []);

  useEffect(() => {
    if (!panelRef.current) return;
    if (open) {
      gsap.fromTo(
        panelRef.current,
        { opacity: 0, y: 16, scale: 0.96, transformOrigin: "bottom right" },
        { opacity: 1, y: 0, scale: 1, duration: 0.28, ease: "power3.out" }
      );
    }
  }, [open]);

  function toggle() {
    if (buttonRef.current) {
      gsap.fromTo(buttonRef.current, { rotate: 0 }, { rotate: 360, duration: 0.5, ease: "power2.out" });
    }
    if (open && panelRef.current) {
      gsap.to(panelRef.current, {
        opacity: 0,
        y: 16,
        scale: 0.96,
        duration: 0.18,
        ease: "power2.in",
        onComplete: () => setOpen(false),
      });
    } else {
      setOpen(true);
    }
  }

  async function submit() {
    const q = question.trim();
    if (!q || asking) return;
    setMessages((m) => [...m, { from: "user", text: q }]);
    setQuestion("");
    setAsking(true);
    try {
      const res = await fetch(`/api/cases/${caseId}/copilot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q }),
      });
      const data = await res.json();
      setMessages((m) => [...m, { from: "assistant", text: res.ok ? data.answer : `Error: ${data.error ?? "request failed"}` }]);
    } catch {
      setMessages((m) => [...m, { from: "assistant", text: "Could not reach the backend. Is it running?" }]);
    } finally {
      setAsking(false);
    }
  }

  return (
    <>
      {open && (
        <div
          ref={panelRef}
          style={{
            position: "fixed",
            right: 24,
            bottom: 96,
            width: "var(--assistant-panel-width)",
            height: "min(560px, 70vh)",
            background: "#fff",
            borderRadius: "var(--radius-lg)",
            border: "1px solid var(--border-default)",
            boxShadow: "var(--shadow-lg)",
            zIndex: 300,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "14px 18px",
              borderBottom: "1px solid var(--border-default)",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              background: "var(--brand-red)",
              color: "#fff",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700 }}>
              <LuBrainCircuit size={18} />
              AI Assistant
            </div>
            <span onClick={toggle} style={{ cursor: "pointer", display: "flex", opacity: 0.9 }}>
              <Icon name="x" color="#fff" />
            </span>
          </div>
          <div style={{ flex: 1, overflowY: "auto", padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
            {messages.length === 0 && (
              <div style={{ fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
                Ask a natural-language question about this case — e.g. &ldquo;Why was this flagged?&rdquo;
              </div>
            )}
            {messages.map((m, i) => (
              <ChatBubble key={i} from={m.from}>
                {m.from === "assistant" ? <AssistantMarkdown text={m.text} /> : m.text}
              </ChatBubble>
            ))}
            {asking && <ChatBubble from="assistant">Thinking…</ChatBubble>}
          </div>
          <div style={{ padding: 14, borderTop: "1px solid var(--border-default)" }}>
            <input
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submit();
              }}
              placeholder="Ask a question about this case…"
              style={{
                width: "100%",
                padding: "10px 12px",
                border: "1px solid var(--border-strong)",
                borderRadius: "var(--radius-md)",
                fontSize: "var(--text-sm)",
                fontFamily: "inherit",
              }}
            />
          </div>
        </div>
      )}

      <button
        ref={buttonRef}
        onClick={toggle}
        title="Ask the AI assistant about this case"
        aria-label="Ask the AI assistant"
        onMouseEnter={(e) => gsap.to(e.currentTarget, { scale: 1.08, duration: 0.18, ease: "power2.out" })}
        onMouseLeave={(e) => gsap.to(e.currentTarget, { scale: 1, duration: 0.18, ease: "power2.out" })}
        style={{
          position: "fixed",
          right: 24,
          bottom: 24,
          width: 58,
          height: 58,
          borderRadius: "50%",
          background: "var(--brand-red)",
          border: "none",
          color: "#fff",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          cursor: "pointer",
          boxShadow: "var(--shadow-lg)",
          zIndex: 300,
        }}
      >
        <LuBrainCircuit size={26} />
      </button>
    </>
  );
}
