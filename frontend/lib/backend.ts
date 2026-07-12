// Thin proxy to the FastAPI backend for the two actions that need real business
// logic (LangGraph pipeline, LLM calls) — never reimplemented here. Everything else
// reads straight from the shared SQLite file via Prisma (see lib/db/*).

const BACKEND_URL = process.env.BACKEND_URL ?? "http://127.0.0.1:8000";

async function backendFetch(path: string, init?: RequestInit) {
  const res = await fetch(`${BACKEND_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`Backend request failed (${res.status}): ${detail}`);
  }
  return res.json();
}

export function runPipeline(caseId: string) {
  return backendFetch(`/cases/${caseId}/run`, { method: "POST" });
}

export function askCopilot(caseId: string, question: string) {
  return backendFetch(`/cases/${caseId}/copilot`, {
    method: "POST",
    body: JSON.stringify({ question }),
  });
}
