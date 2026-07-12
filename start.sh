#!/bin/sh
# Runs both processes in one container so they can share the local SQLite file:
# the FastAPI/LangGraph backend on an internal-only port, and Next.js on the
# port the host (Render) actually exposes to the internet. The backend is never
# reachable from outside the container — the frontend's server-side code is the
# only caller (via BACKEND_URL), same as local dev.
set -e

cd /app
python3 -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 &
BACKEND_PID=$!
trap 'kill "$BACKEND_PID" 2>/dev/null || true' EXIT INT TERM

cd /app/frontend
exec npx next start -p "${PORT:-3000}" -H 0.0.0.0
