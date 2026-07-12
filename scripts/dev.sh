#!/bin/sh
# Runs the backend (uvicorn --reload) and frontend (next dev) together for local
# development, sharing the one SQLite file the way the app is designed. Not used
# in production — see Dockerfile/start.sh for the single-container deploy path.
set -e
cd "$(dirname "$0")/.."

if [ -f .venv/Scripts/activate ]; then
    . .venv/Scripts/activate   # Windows venv layout
elif [ -f .venv/bin/activate ]; then
    . .venv/bin/activate       # POSIX venv layout
fi

uvicorn backend.main:app --reload &
BACKEND_PID=$!
trap 'kill "$BACKEND_PID" 2>/dev/null || true' EXIT INT TERM

(cd frontend && npm run dev)
