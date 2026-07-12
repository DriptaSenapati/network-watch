# Network Watch

AI-enabled counterparty network intelligence and recommendation engine for financial
crime investigators. Given a transaction-monitoring case, the backend automatically
consolidates raw counterparty mentions into canonical entities, builds a counterparty
network graph (including prior-case and cross-case linkage), detects multi-transaction
patterns (structuring, circular flow, pass-through layering), and assembles a
structured case dossier — the full network topology, KYC/PEP/sanctions hits, transfer
windows, and detected patterns. An LLM at temperature 0 (or a deterministic fallback
engine when no API key is configured) reasons over that dossier to decide SAR / EDD /
Dismiss, flags the specific risky entities/connections with a rationale, and loops
that back onto the graph. A conversational copilot lets investigators query an
already-processed case's network in natural language.

See `CLAUDE.md` for the full architecture and data model.

## Prerequisites

- Python 3.11+ (developed against 3.14)
- No database service to install or connect to — the backend stores everything in a
  local SQLite file that it creates and seeds itself on first run. This matters when
  running inside a network that can't reach a hosted database.
- An OpenAI API key (optional — the AI risk decision falls back to a deterministic
  formula-based engine, and the copilot to a raw-context response, if unset, so the
  pipeline runs fully without one; set it to exercise the real temperature-0 LLM
  decision)

## Setup

1. **Create and activate a virtual environment** (from the project root):

   ```bash
   python -m venv .venv
   # Windows (PowerShell):
   .venv\Scripts\Activate.ps1
   # macOS/Linux:
   source .venv/bin/activate
   ```

2. **Install dependencies:**

   ```bash
   pip install -r backend/requirements.txt
   ```

3. **Configure environment variables.** Copy `.env.example` to `.env` and fill in
   your own values:

   ```bash
   cp .env.example .env
   ```

   ```
   SQLITE_DB_PATH=network_watch.db            # optional — this is the default
   OPENAI_API_KEY=                            # optional
   ```

   `.env` is gitignored — never commit real credentials.

4. **Seed the database (optional).** You don't need to do this by hand — the app
   creates `network_watch.db` and seeds it from `data/*.xlsx` automatically the first
   time it runs (see "Running the pipeline" below). To seed explicitly anyway (e.g. to
   pre-warm it, or to re-seed after wiping the file):

   ```bash
   python -m backend.seed
   # or: make seed
   ```

   This is idempotent (upserts on primary key), so it's safe to re-run at any time.

## Running the pipeline

Both options below auto-create and auto-seed `network_watch.db` on first use if it
doesn't already exist (or exists but is empty) — there's nothing to provision first.

The repo ships three seeded demo cases built to exercise distinct points on the
SAR/EDD/Dismiss range — see CLAUDE.md's acceptance-criteria table for exactly what
each demonstrates and what must never happen (the decision engine reasons, so the
*exact* band on a marginal case can differ by one notch from run to run):

| Case ID | Demonstrates |
|---|---|
| `CASE-2026-00422` | Hidden 3-leg circular flow (Meridian Impex → Crestline → Bluepeak → Meridian Impex), revealed only via correspondent banking data |
| `CASE-2026-00440` | Clean network, 240 routine transactions collapsed into one supernode, zero patterns |
| `CASE-2026-00458` | Correspondent-revealed round-trip + a Direct-tier PEP payment + real network-level (cross-case) linkage to `CASE-2025-08812` — run that case first so its network is on disk |

### Option A — run a case directly in Python

```bash
python -c "from backend.pipeline_graph.graph import run_pipeline; \
result = run_pipeline('CASE-2026-00422'); \
rec = result['recommendation']; \
print(rec.decision, rec.confidence, rec.model_used)"
```

### Option B — run the API and call it over HTTP

```bash
make run
# or: uvicorn backend.main:app --reload
```

Then, with the server up on `http://127.0.0.1:8000`:

```bash
# Run the pipeline for a case
curl -X POST http://127.0.0.1:8000/cases/CASE-2026-00422/run

# Fetch the network summary (structural facts — watchlist hits, pattern flags, tier/link counts)
curl http://127.0.0.1:8000/cases/CASE-2026-00422/summary

# Fetch the AI recommendation
curl http://127.0.0.1:8000/cases/CASE-2026-00422/recommendation

# Fetch the network graph (nodes + edges)
curl http://127.0.0.1:8000/cases/CASE-2026-00422/network

# Ask the copilot a question about an already-processed case
curl -X POST http://127.0.0.1:8000/cases/CASE-2026-00422/copilot \
  -H "Content-Type: application/json" \
  -d '{"question": "Why was this case recommended for SAR filing?"}'
```

Interactive API docs are available at `http://127.0.0.1:8000/docs` while the server
is running.

## Tests

```bash
make test          # full test suite
make calibrate      # the three seeded demo cases only — prints the live decision
                     # (and which engine produced it) for each and asserts against
                     # the acceptance criteria in CLAUDE.md (decision + structural
                     # facts, never a hardcoded score/confidence)
```

Both run against the local SQLite datastore, auto-created and auto-seeded on first
use — no setup required beyond having `data/*.xlsx` present.

## Project layout

```
backend/
├── main.py               # FastAPI routes (thin wiring only)
├── seed.py                # Excel -> SQLite seeding
├── config/                # scoring_config.yaml + loader
├── models/                 # shared Pydantic schemas
├── datastore/               # the only place that imports sqlite3
├── modules/                  # pure business logic, one folder per pipeline stage
├── pipeline_graph/            # the LangGraph StateGraph that runs the pipeline
├── copilot/                    # separate LangGraph for investigator Q&A
└── tests/                       # calibration + per-module integration tests

data/                       # seed Excel files (CUSTOMERS, TRANSACTIONS, CASES, ALERTS)

frontend/                   # Next.js investigator UI — reads the same network_watch.db
                             # via Prisma; see frontend/README.md for setup
```
