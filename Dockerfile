# Single-container deploy: both the FastAPI/LangGraph backend and the Next.js
# frontend run in the same container so they can share the one local SQLite file
# the way this app is designed (frontend's Prisma client reads it directly — see
# CLAUDE.md's "local SQLite file, not a hosted service" architecture note). This
# is NOT a design meant to scale past a single instance; it's the minimal way to
# host the app as-is on a platform with a real persistent-during-uptime disk.

# ---- Stage 1: build the frontend ----
FROM node:20-bookworm-slim AS frontend-build
WORKDIR /app/frontend

# better-sqlite3 (Prisma's sqlite driver adapter) is a native module compiled at
# install time — needs a C++ toolchain + python3 for node-gyp.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY frontend/package.json frontend/package-lock.json* ./
RUN npm ci

COPY frontend/ ./
# prisma generate only needs the schema file (types), not a live DB connection.
RUN npx prisma generate
RUN npm run build

# ---- Stage 2: runtime image with both Python and Node ----
FROM node:20-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Backend
COPY backend/requirements.txt backend/requirements.txt
RUN pip install --no-cache-dir --break-system-packages -r backend/requirements.txt
COPY backend/ backend/
COPY data/ data/

# Frontend (built artifacts + full node_modules, needed for `next start`)
COPY --from=frontend-build /app/frontend /app/frontend

COPY start.sh /app/start.sh
RUN chmod +x /app/start.sh

ENV PYTHONUNBUFFERED=1
# Backend's SQLite path and the frontend's Prisma DATABASE_URL both resolve
# relative to their own process's cwd (see backend/datastore/client.py's
# _db_path() and start.sh below) — both land on /app/network_watch.db as long as
# each process is launched from the right directory, exactly like local dev.
ENV SQLITE_DB_PATH=network_watch.db

EXPOSE 3000
CMD ["/app/start.sh"]
