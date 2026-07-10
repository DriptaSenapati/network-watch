# Network Watch

AI-enabled counterparty network intelligence and recommendation engine for financial
crime investigators. Given a transaction-monitoring case, the backend automatically
consolidates raw counterparty mentions into canonical entities, builds a scored
counterparty network graph, detects multi-transaction patterns (structuring, circular
flow, pass-through layering), computes an explainable entity → network → composite
risk score, and produces an AI-generated SAR / EDD / Dismiss recommendation with full
score decomposition. A conversational copilot lets investigators query an already-
processed case's network in natural language.

See `CLAUDE.md` for the full architecture and data model.

## Prerequisites

- Python 3.11+ (developed against 3.14)
- A MongoDB instance — local `mongod`, a local Docker container, or a hosted cluster
  (e.g. MongoDB Atlas free tier)
- An OpenAI API key (optional — the AI recommendation and copilot narratives fall
  back to a deterministic template if unset, so the pipeline runs fully without one)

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
   MONGODB_URI=mongodb://localhost:27017      # or your Atlas/hosted connection string
   MONGODB_DB_NAME=network_watch
   OPENAI_API_KEY=                            # optional
   ```

   `.env` is gitignored — never commit real credentials.

4. **Seed the database** from the Excel fixtures in `data/`:

   ```bash
   python -m backend.seed
   # or: make seed
   ```

   This is idempotent (upserts on primary key), so it's safe to re-run.

## Running the pipeline

The repo ships two seeded demo cases built to exercise opposite ends of the
SAR/EDD/Dismiss range:

| Case ID | Expected outcome |
|---|---|
| `CASE-2026-00422` | **SAR** — hidden 3-leg circular flow (Meridian Impex → Crestline → Bluepeak → Meridian Impex) |
| `CASE-2026-00440` | **Dismiss** — clean network, 240 routine transactions collapsed into one supernode |

### Option A — run a case directly in Python

```bash
python -c "from backend.pipeline_graph.graph import run_pipeline; \
result = run_pipeline('CASE-2026-00422'); \
print(result['network_summary'].band, result['network_summary'].composite_score)"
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

# Fetch the computed score breakdown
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
make calibrate      # the two seeded demo cases only — prints the live computed
                     # score/band for each and asserts against the acceptance
                     # criteria in CLAUDE.md (band + structural facts, never a
                     # hardcoded score)
```

Both require a live MongoDB connection configured via `.env`.

## Project layout

```
backend/
├── main.py               # FastAPI routes (thin wiring only)
├── seed.py                # Excel -> MongoDB seeding
├── config/                # scoring_config.yaml + loader
├── models/                 # shared Pydantic schemas
├── datastore/               # the only place that imports pymongo
├── modules/                  # pure business logic, one folder per pipeline stage
├── pipeline_graph/            # the LangGraph StateGraph that runs the pipeline
├── copilot/                    # separate LangGraph for investigator Q&A
└── tests/                       # calibration + per-module integration tests

data/                       # seed Excel files (CUSTOMERS, TRANSACTIONS, CASES, ALERTS)
```
