# CLAUDE.md

## Project Background & Goal

This is an AI-enabled counterparty network intelligence and recommendation engine for
financial crime investigators, built for a bank Risk & Compliance hackathon. Do not use
any project/team codename anywhere in code, comments, collection names, or generated
output — refer to it only as "the platform" or "the engine."

**Problem it solves:** When a transaction-monitoring alert (DRA) fires on a customer,
investigators currently piece together the customer's counterparty network manually —
cross-referencing transactions, KYC records, sanctions/PEP watchlists, and prior case
history by hand. This is slow and inconsistent.

**What the platform does:** At case generation, it automatically:
1. Consolidates every raw counterparty mention into canonical entities (probabilistic
   record linkage — Fellegi-Sunter), including linkage across cases (persistent
   entity registry) and prior/cross-case history
2. Builds a counterparty network graph (1st/2nd hop, 6-month transaction lookback,
   subject- and network-level prior-case linkage)
3. Detects multi-transaction patterns (structuring, circular flow, pass-through layering)
4. Assembles a structured case dossier — the full network topology, hop distance,
   transfer windows, KYC/PEP/sanctions/watchlist hits, prior/cross-case links, and
   detected patterns, with no scoring or opinion applied
5. An LLM (temperature 0) — or a deterministic fallback engine when no LLM is
   available — reasons over that dossier to decide SAR / EDD / Dismiss, identifies
   which specific entities/connections are risky and why, and emits a numeric
   confidence; the decision then loops back to flag those entities/connections on
   the persisted graph, additive to the pattern highlighting already there
6. Exposes a conversational copilot (LangGraph) for investigators to query the network
   in natural language

**This file is backend-only.** Backend is Python. No frontend concerns belong here.

---

## Architecture Overview

- **Database: local SQLite file, not a hosted service.** This runs inside a bank
  network that cannot reach an external database, so there is no MongoDB, no Docker,
  no network dependency for storage — just a single `.db` file on disk
  (`SQLITE_DB_PATH` in `.env`, default `network_watch.db` in the project root). All
  collections — both the base reference data and the runtime-populated pipeline
  outputs — live in this one file. Each logical "collection" named throughout this
  document is implemented as one SQLite table storing a JSON document per row (a
  `data` column) plus a handful of indexed lookup columns for that collection's own
  query patterns (see `backend/datastore/client.py`'s `COLLECTION_MODELS` map) — this keeps
  every schema below accurate as a *document* shape, just persisted on SQLite instead
  of Mongo.
- **Self-bootstrapping is a hard requirement, not a nice-to-have.** There is no
  separate infra setup step to hand-wave: on first run, if the `.db` file doesn't
  exist, the code creates it and the full schema, then seeds the five base collections
  from `data/*.xlsx`. If the file already exists but is empty (e.g. a fresh clone with
  an empty file, or someone wiped the base tables), the code detects that and seeds it
  too. This runs automatically both from the FastAPI startup hook (`make run` / API
  entrypoint) and from `run_pipeline()` itself (direct/script invocation) — see
  `backend/datastore/client.py::ensure_database_ready()`. Nobody should ever need to
  remember a manual provisioning step before the app works.
- **Excel is the seed source, not the runtime source of truth.** Once seeded into the
  SQLite datastore, all reads/writes during pipeline execution go through it — the
  Excel files are not re-read at request time.
- **`data/` folder** in the project root holds the source Excel files:
  - `data/CUSTOMERS.xlsx`
  - `data/TRANSACTIONS.xlsx`
  - `data/CORRESPONDENT_TRANSACTIONS.xlsx`
  - `data/CASES.xlsx`
  - `data/ALERTS.xlsx`
- A seeding script (`backend/seed.py`) reads each Excel file with `pandas`/`openpyxl`
  and inserts one document (row) per matching collection/table (lower-cased table
  name: `customers`, `transactions`, `correspondent_transactions`, `cases`, `alerts`).
  Idempotent — upsert on primary key, not blind insert — so it's safe to run again
  after fixing a data issue, and safe to be invoked automatically by
  `ensure_database_ready()`.
- **Data hygiene on load:**
  - Coerce boolean-like Excel values (`TRUE`/`FALSE`, `Y`/`N`, `Yes`/`No`, `1`/`0`) to
    Python `bool` explicitly — raise on unrecognized values rather than defaulting silently.
  - Treat empty strings, `"N/A"`, `"NA"`, `"-"`, and whitespace-only cells as `null`,
    not as literal values.
  - Read all ID/account-number fields as strings (`dtype=str`) so Excel doesn't strip
    leading zeros or coerce them to floats.
  - Dates load as ISO `YYYY-MM-DD` strings or native `datetime` — pick one and apply
    it consistently across every collection.

---

## Backend Modules

Modules 1-8 below (Case Ingestion through Network Annotation) are not called as a
plain sequential Python function chain — they execute as **nodes in a single LangGraph
`StateGraph`** that IS the pipeline. See "Pipeline Orchestration (LangGraph)" below for
how that's structured; the list here is the logical module boundaries, not the calling
mechanism.

1. **Case Ingestion** — receives the case/alert trigger, loads the customer profile,
   initializes the case workspace.
2. **Counterparty Discovery & Enrichment (Entity Consolidator)** — resolves raw
   counterparty mentions into canonical entities (Fellegi-Sunter probabilistic
   linkage), then screens each canonical entity against KYC/watchlists.
3. **Pattern Detection** — ingests DRA typology tags and layers graph-derived
   multi-transaction pattern detection on top (structuring, circular flow,
   pass-through layering).
4. **Network Construction** — builds the graph (nodes + edges), 1st/2nd hop
   traversal, 6-month transaction lookback, visibility tiers with collapsed
   supernodes for low-materiality counterparties, and subject-/network-level
   prior-case linkage (including cross-case links via shared canonical entities).
5. **Network Intelligence Assembly** — deterministic, no LLM, no scoring: bundles the
   graph topology, enrichment, patterns, and prior/cross-case links into one
   structured `CaseDossier` — everything the AI Risk Decision Engine needs, in one
   auditable place.
6. **AI Risk Decision Engine** — an LLM at temperature 0 (or a deterministic fallback
   engine when no LLM is available) reasons over the dossier to decide SAR / EDD /
   Dismiss, identifies which specific entities/connections are risky and why, and
   emits a numeric confidence. See "AI Risk Decision Engine" below.
7. **Network Annotation** — loops the decision back onto the persisted graph: writes
   the engine's risky-entity/risky-edge findings onto the relevant nodes/edges,
   additive to (never replacing) the pattern-participant highlighting already there.
8. **LangGraph Conversational Copilot** — a **separate** graph from the pipeline above.
   Invoked on-demand per investigator query, after the pipeline graph has already run
   and persisted its results — natural-language querying over the case network.
9. **Audit Trail** — logs every computation and decision. For modules 1-7, this is a
   node-wrapper hook on the pipeline graph itself (see below), not a manual call each
   module has to remember to make.

---

## Pipeline Orchestration (LangGraph)

**The whole case-processing flow — CASES trigger through entity consolidation,
enrichment, pattern detection, network construction, dossier assembly, and the AI
risk decision — runs as one LangGraph `StateGraph`.** This is a deliberate
architectural choice, not just an implementation detail of the copilot.

### Shared pipeline state

One `PipelineState` (Pydantic model or `TypedDict`) flows through every node:

```python
class PipelineState(TypedDict):
    case_id: str
    customer_id: str
    transactions: list[Transaction]
    correspondent_transactions: list[CorrespondentTransaction]
    canonical_entities: list[CanonicalEntity]
    enrichment: dict[str, CounterpartyEnrichment]   # keyed by canonical_entity_id
    patterns: list[PatternRecord]
    graph_nodes: list[GraphNode]
    graph_edges: list[GraphEdge]
    network_summary: CaseNetworkSummary | None
    case_dossier: CaseDossier | None
    recommendation: AIRecommendation | None
```

Each node reads only the state keys it needs and writes only the keys it owns — same
discipline as the collection ownership rule (module boundaries in, module boundaries
out). A node's actual persistence side-effect (writing to `counterparty_enrichment`,
`patterns`, etc.) still goes through `datastore/repository.py` — the LangGraph state is
the in-memory working data passed node-to-node during one pipeline run, not a
replacement for the SQLite datastore as the durable store.

### Graph structure

```
case_ingestion
      │
      ▼
entity_consolidation
      │
      ▼
counterparty_enrichment
      │
      ▼
pattern_detection
      │
      ▼
network_construction
      │
      ▼
network_intelligence_assembly
      │
      ▼
ai_risk_assessment
      │
      ▼
network_annotation
      │
      ▼ (conditional edge: only if recommendation.decision == "SAR")
sar_filing
```

Pattern detection and network construction stay deterministic data-gathering
modules; `network_intelligence_assembly` bundles their output into one structured
`CaseDossier` (no LLM, no scoring); `ai_risk_assessment` is the actual decision (an
LLM at temperature 0, or the deterministic fallback engine); `network_annotation`
loops the decision back onto the persisted graph.

Mostly linear, but LangGraph earns its place over a plain function chain for two
reasons specific to this pipeline:

- **Conditional edges** — e.g. the `sar_filing` node only fires if
  `ai_risk_assessment`'s resulting `recommendation.decision == "SAR"`; EDD/Dismiss
  cases terminate one node earlier. Hop-2 selective network expansion (per the Hop
  logic section above) is also naturally a conditional/looping edge within
  `network_construction` rather than nested if-logic.
- **Uniform observability** — every node's input/output state is inherently visible to
  LangGraph's execution trace. Wire `audit_trail` as a single callback attached to the
  graph (fires after every node) instead of each module remembering to make its own
  audit-write call. One central point, impossible to forget in a new module — and for
  `network_intelligence_assembly`/`ai_risk_assessment` specifically, the full dossier
  and full engine output are logged into `details`, giving a durable "what exactly was
  shown to the model, and what it decided and why" audit record.

### Copilot is a second, independent graph

The conversational copilot does **not** extend or re-enter the pipeline graph above.
It's invoked separately, per investigator query, and reads from the already-persisted
collections (`network_graph_nodes`, `case_network_summary`,
`ai_recommendations`, etc.) that the pipeline graph wrote. Keep these as two distinct
`StateGraph` definitions in code — conflating them would mean every investigator
question re-runs entity consolidation and scoring, which is both wasteful and wrong
(the copilot should answer from what was already decided, not recompute it).

---

## Directory structure
```
backend/
├── main.py                      # thin wiring layer — no business logic here, just routes/entrypoint
├── seed.py                      # reads data/*.xlsx, writes the 5 base collections
├── config/
│   └── scoring_config.yaml      # fallback-engine weights/floors/decay/bands — see AI Risk Decision Engine section
├── llm/
│   └── client.py                 # shared OpenAI client wrapper — get_openai_client(), complete_structured() (temp 0)
├── models/                      # shared Pydantic v2 schemas — the single source of truth
│   ├── base.py                  # Customer, Transaction, CorrespondentTransaction, Case, Alert (mirrors the 5 base collections)
│   ├── canonical_entity.py
│   ├── graph.py                 # GraphNode, GraphEdge
│   ├── pattern.py                # PatternRecord
│   ├── dossier.py                # CaseDossier and its nested Dossier* models — the AI Risk Decision Engine's input
│   ├── scoring.py                # CaseNetworkSummary, AIRecommendation, LLMRiskDecision; ScoreBreakdown (fallback-engine-internal only)
│   └── pipeline_state.py         # PipelineState — the shared state object passed between graph nodes
├── datastore/                   # ONLY place allowed to import sqlite3
│   ├── client.py                 # SQLite connection singleton, schema, self-bootstrap
│   └── repository.py             # typed get/set per collection, used by every module
├── modules/                     # pure business logic — no LangGraph imports here
│   ├── case_ingestion/
│   ├── entity_consolidation/     # Fellegi-Sunter — populates canonical_entities
│   ├── counterparty_enrichment/  # KYC/watchlist screening — populates counterparty_enrichment
│   ├── pattern_detection/        # populates patterns, pattern_transaction_bridge
│   ├── network_construction/     # populates network_graph_nodes, network_graph_edges (incl. prior/cross-case links)
│   ├── network_intelligence/     # assemble_dossier() — deterministic, no LLM; populates case_network_summary's structural facts
│   ├── ai_risk_assessment/       # the decision: LLM (temp 0) or deterministic fallback; populates ai_recommendations, sar_filings
│   └── risk_scoring/             # the deterministic FALLBACK engine only — called from ai_risk_assessment, not a pipeline node
├── pipeline_graph/               # the LangGraph StateGraph that IS the pipeline
│   ├── nodes.py                  # one node function per module, wraps modules/* logic
│   ├── graph.py                  # StateGraph definition, edges (incl. conditional), compiled graph
│   └── audit_hook.py             # single callback wired to every node -> audit_trail
├── copilot/                      # SEPARATE LangGraph — reads persisted results, never touches pipeline_graph
│   └── graph.py
├── tests/
│   ├── test_calibration.py       # the make calibrate target — decision + structural assertions
│   └── ...                       # one integration test per module boundary
└── requirements.txt

data/                             # source Excel files — read once, at seed time only
├── CUSTOMERS.xlsx
├── TRANSACTIONS.xlsx
├── CORRESPONDENT_TRANSACTIONS.xlsx
├── CASES.xlsx
└── ALERTS.xlsx
```

**Rule:** no module accesses `sqlite3` directly outside `backend/datastore/`. All reads
and writes go through that interface, so the storage layer can change without touching
business logic.

### Shared contracts & dependency-impact protocol

Six people will be touching this codebase semi-independently. To stop schema drift:

- Every shared model lives in `backend/models/` — `CanonicalEntity`, `GraphNode`,
  `GraphEdge`, `PatternRecord`, `CaseDossier`, `AIRecommendation`, plus one model per
  base collection. Every module imports from here. Nobody forks a local copy of a
  shared model. (`ScoreBreakdown` and its nested classes still live in
  `models/scoring.py` too, but are the deterministic fallback engine's internal
  working data only — never persisted, never part of `PipelineState`.)
- **Before modifying any shared function signature, Pydantic model, or collection
  schema, grep the codebase for every consumer of it and update them in the
  same change.** This is the single biggest defense against integration-day breakage
  across a part-time team.
- Give each module an explicit "Downstream impact" note listing which other modules
  read its output — e.g. `canonical_entities` ripples into Pattern Detection (consumes
  canonical IDs, not raw names), Network Intelligence Assembly (assembles the dossier
  from canonical entities), Copilot (queries by canonical ID), and the `audit_hook`
  (logs every resolution decision automatically via the pipeline graph, not a manual
  call inside the module).
- Add one integration test per module boundary: seed → consolidate → build network for
  a known case, assert expected structure exists. One such test per demo case turns
  "should work" into an executable acceptance check — see the calibration table below.

---

## Network Construction Details

### Prior-case linkage

Two linkage levels — both real, both implemented:

- **Subject-level**: other `cases` rows where the same customer was the subject
  (`repository.list_cases_for_customer`).
- **Network-level (cross-case)**: prior cases whose *already-persisted* network
  shares any `canonical_entity_id` with the current case's counterparties, even when
  the case subject differs entirely — `repository.list_prior_network_links` queries
  `network_graph_nodes` across all other cases for a matching `canonical_entity_id`.
  This is why `canonical_entities` persisting across cases (per its own model
  docstring) matters: it's the join key. Requires the *other* case to have already
  run through the pipeline at least once so its network is on disk — a case run
  before any of its cross-case counterparts have been processed simply won't find
  the link yet, the same way a human investigator wouldn't either.
- `GraphNode(entity_type=PRIOR_CASE)` records **factual metadata only** — case
  reference, investigator decision/status, which linkage level, and
  `linked_entity_node_id` (the specific node in *this* case's own graph the link is
  about: the subject for subject-level links, the specific shared counterparty for
  network-level links) — connected via a dotted `edge_kind="PRIOR_CASE_LINK"` edge.
  No scoring/decay formula lives in Network Construction anymore; the AI Risk
  Decision Engine judges a prior-case link's materiality itself from these facts
  (case disposition, recency, which entity) via the dossier's `prior_case_links`.
  The old `contribution_points = 20 * disposition_weight * decay` formula (disposition
  weights `SAR_FILED=1.0`/`ESCALATED=0.7`/`DISMISSED=0.1`, linear recency decay over
  `prior_case_lookback_months: 12`) still exists, but only inside the deterministic
  fallback engine (`backend/modules/risk_scoring/score.py`), computed from these same
  facts when no LLM is available — see "AI Risk Decision Engine" below.

### Visibility tiers & history window

- **Tier 1 (always visible)**: subject; counterparties of alerted transactions; any
  entity with a sanctions/PEP/internal-watchlist flag regardless of when it
  transacted; any pattern participant.
- **Tier 2 (collapsed)**: remaining historical counterparties, grouped into
  "supernodes" by category (e.g. `member_count`, `aggregate_amount_usd`, label
  "+14 low-risk retail counterparties, $23,400"). Client-side expansion — the API
  returns the full graph with tier flags in one response, no refetch on expand.
- Parallel edges between the same node pair aggregate into one edge
  (`txn_count`, `total_amount_usd`, `transaction_ids` for drill-down).
- History window: `history_lookback_months: 6` (config, not constant).

### Hop logic

- Hop 1 = direct counterparties of subject. Hop 2 = for each hop-1 canonical entity,
  query `transactions` for any row where it appears as originator or beneficiary
  (HSBC-visible legs only), excluding edges already in hop 1.
- **Selective expansion** — a hop-1 node expands to hop 2 only if: (a) watchlist flag,
  (b) `risk_score >= hop2_expansion_threshold` (config, default 50), (c) pattern
  participant, or (d) explicit investigator request (`expand_entity_ids` param).
- **Cycles**: a traversal landing back on the subject is NOT deduped away — dedupe
  nodes on `canonical_entity_id`, keep all edges; the cycle itself feeds pattern
  detection (this is how the C002 circular-flow cycle stays intact).

---

## AI Risk Decision Engine

**There is no deterministic composite-score formula deciding SAR/EDD/Dismiss
anymore.** The decision is made by an LLM (temperature 0) given the full
`CaseDossier` — or by a deterministic fallback engine, reusing the platform's
original formula-based scoring, when no `OPENAI_API_KEY` is configured. Both paths
emit the exact same `AIRecommendation` shape; nothing downstream needs to know which
one ran except via `model_used`.

### The dossier — what the engine sees

`backend/modules/network_intelligence/assemble.py::assemble_dossier(...)` is pure,
deterministic, no LLM — it bundles, per case:
- Every individually-visible entity (subject, Tier-1/Tier-2 counterparties): hop
  distance, visibility tier, party type (individual/corporate/bank), KYC status,
  sanctions/PEP(tier)/adverse-media/internal-watchlist/FATF flags, pattern
  participation, and **that entity's own transaction line items** (narrative text,
  amount, date, per-transaction flags) — not just an aggregate count, so a benign
  explanation is never invisible to the engine just because no pattern fired.
  Supernode-collapsed entities stay aggregate-only by design (member count +
  aggregate amount) — that's the entire point of collapsing routine noise.
- Every edge: kind, transaction count/total amount, and its **transfer window**
  (first/last underlying transaction date).
- Every detected pattern, expanded inline with its **full participant entity
  detail** and its **individual underlying transactions** — never just labels/IDs
  the model would have to cross-reference.
- Every prior-case link (subject- and network-level/cross-case), with case
  reference, disposition, recency, and which specific entity the link is about.
- DRA alert narratives and the case's own trigger score/driver.

The dossier's full JSON is written into the `network_intelligence_assembly` audit
trail entry — the durable "what exactly was shown to the model" record.

### The decision

`backend/modules/ai_risk_assessment/assess.py::make_assessment(...)`:
1. If `OPENAI_API_KEY` is configured: calls the LLM with the dossier as structured
   JSON, **temperature 0**, using structured-output parsing against `LLMRiskDecision`
   (decision, confidence, a 0-100 self-assessed `ai_risk_score` for gauge
   visualization only — never a formula, purely descriptive — overall risk level,
   an executive summary, key evidence bullets, and the specific `risky_entities`/
   `risky_edges` it identified with a rationale for each, keyed by `node_id`/
   `edge_id`). System prompt instructs the model to ground every claim strictly in
   the dossier (never invent a fact) and to weigh isolated signals against
   corroboration before escalating (a single fully-explained, uncorroborated signal
   is ordinarily Dismiss-worthy; SAR requires clear corroboration — a
   DRA-corroborated pattern, a hard hit at hop≤1, or multiple converging signals).
2. On any failure (or no API key), falls back to
   `backend/modules/risk_scoring/score.py` — the platform's original deterministic
   formula engine (entity/hop-decay/structure/composite scoring, unchanged, still
   config-driven from `config/scoring_config.yaml`) — then translates its
   `ScoreBreakdown` into the identical `AIRecommendation` shape the LLM would have
   produced (risky entities/edges synthesized from non-zero contribution rows, key
   evidence from the breakdown lines). This keeps CI and offline dev fully
   deterministic and reproducible without ever calling out to a network.
3. **Compliance guardrail, applied uniformly regardless of which path ran**: a
   sanctions or PEP-tier1 hit at hop≤1 forces at least EDD, never Dismiss — the one
   non-negotiable floor kept from the old scoring config's `overrides` list
   (`MIN_EDD_SANCTIONS_HOP1`/`MIN_EDD_PEP_TIER1_HOP1`), logged to
   `AIRecommendation.overrides_triggered`.

### Loop-back — Network Annotation

`network_annotation` (a pipeline node, not part of `assess.py`) reads
`risky_entities`/`risky_edges` off the resulting `AIRecommendation` and writes
`llm_risk_level`/`llm_rationale` onto exactly those `GraphNode`/`GraphEdge` rows —
additive on top of `pattern_participant` (never replacing it), so a detected
pattern's participants stay pre-highlighted regardless of what the engine
separately flags.

### Fallback engine's config (used only when no LLM is available)

`config/scoring_config.yaml`, versioned (`config_version: "v2-calibrated"`) — never
hardcode weights in code:

```yaml
weights: { w1_subject: 0.25, w2_max_contribution: 0.30, w3_top3_mean: 0.15, w4_structure: 0.30 }
hop_decay_base: 0.6
hard_flag_floor: 40           # sanctions, PEP tier-1, internal watchlist
decay_exempt: [SANCTIONS_HOP_LE_1, PATTERN_PARTICIPANT]
entity_signals:
  sanctions_floor: 90
  pep_tier1: 50
  pep_tier2: 35
  internal_watchlist: 30
  adverse_media: { low: 10, medium: 15, high: 25 }
  prior_case_base: 20
  disposition_weights: { SAR_FILED: 1.0, ESCALATED: 0.7, DISMISSED: 0.1 }
  fatf_grey: 15
  fatf_black: 25
  kyc_gap: 10
  cash_intensity_anomaly: 15
  unexplained_volume: 15
  pattern_participant: 35
structure:
  pattern_weights: { CIRCULAR_FLOW: 70, STRUCTURING: 65, PASS_THROUGH: 55, MULE_FAN_IN: 55, CROSS_CASE: 45 }
  dra_corroboration_factor: 0.5      # x matched pattern weight
  dra_standalone_factor: 15          # x dra_score (0-1)
  cap: 100
case_bonuses: { sanctions_hop_le_1: 25, pep_tier1_hop_le_1: 15 }
bands: { sar_min: 65, edd_min: 40 }   # SAR >= 65, EDD 40-64, DISMISS < 40
prior_case_lookback_months: 12
history_lookback_months: 6
hop2_expansion_threshold: 50
```

**Fallback formulas** (unchanged from the platform's original design, now
secondary):
- **Level 1 — Entity score (0-100):** `entity_score = min(100, Σ signal contributions)`.
  Signals are additive except sanctions, which sets a floor of 90 rather than adding.
- **Level 2 — Network-adjusted contribution:**
  `contribution = max(entity_score * 0.6**hop, hard_flag_floor if hard-flagged else 0)`.
  Decay-exempt entities (sanctions at hop ≤ 1, pattern participants) take the full
  `entity_score` with no hop decay.
- **Structure score (0-100):**
  `min(100, max_pattern_weight + 0.5 * Σ(other pattern weights) + dra_corroboration + dra_score * 15)`.
- **Composite:**
  `composite = w1*subject_entity_score + w2*max_contribution + w3*top3_mean_contribution + w4*structure_score + Σ case_bonuses`,
  clamped to 100, banded at `sar_min: 65` / `edd_min: 40`. This composite becomes
  `AIRecommendation.ai_risk_score` and the band becomes `decision` when this path runs.

### Acceptance criteria for the three seeded cases

**The decision is never hardcoded anywhere — it is always the live output of the AI
Risk Decision Engine (LLM or fallback) reasoning over whatever is in the local
datastore at the time.** Nothing in this file, in tests, or in seed data should
assert a specific `ai_risk_score`/confidence as an expected value — those numbers
are only ever correct for one exact snapshot of inputs (and, for the LLM path, one
exact model), and asserting them invites tuning prompts/config to hit a number
instead of trusting the engine's reasoning.

What we're actually validating is **intent**: the three seeded cases were built to
demonstrate distinct points on the SAR/EDD/Dismiss range, and the pipeline should
recover that intent from the data alone — not from anything told to it about the
case. Because the primary decision path is a genuinely reasoning LLM rather than a
fixed formula, the *exact* band on a marginal case can reasonably shift by one notch
(e.g. Dismiss↔EDD on a case with no corroborating signal) without that being a
regression — see the table's "Never" column for what must always hold regardless.

| case_id | Data was built to demonstrate | Never | Why (structural facts present in the seed data) |
|---|---|---|---|
| CASE-2026-00422 (C002) | The engine catching a sophisticated, hidden pattern | **Dismiss** | 3-edge circular flow: subject → CE-Crestline → CE-Bluepeak → subject, closing within 9 days with 4.08% value decay and generic/no trade documentation; "Crestline Global FZE" and "CRESTLINE GLBL FZE LLC" only resolve to one canonical entity if the consolidator runs correctly |
| CASE-2026-00440 (C010) | The engine correctly clearing noise instead of over-flagging | **SAR** | Single regulated, verified counterparty (probate solicitor) with a fully explanatory narrative; Tier-1 nodes ≤ 5; one supernode collapsing 240 routine low-value transactions ($61,300 aggregate); zero patterns; zero watchlist hits. (A cautious engine may reasonably ask for a light EDD touch on the first-time high-value transfer even so — that's a legitimate judgment call, not over-flagging; a SAR filing with nothing to corroborate it would be.) |
| CASE-2026-00458 (C011) | Correspondent-revealed round-trip + a Direct-tier PEP payment + real network-level (cross-case) linkage — the capability this redesign added | **Dismiss** | Veridian Commodities Ltd → Nordholm Trading OU → [hidden correspondent leg] → Falkstone Resources DMCC → Veridian; a direct payment to Dmitri Volkov (Direct PEP, hop≤1 — the compliance guardrail alone already forbids Dismiss here); "Falkstone Resources DMCC" is also a real counterparty of CASE-2025-08812's subject (a different customer entirely) — only discoverable once that case's network has been persisted, exactly the "persists across cases" architecture this file already documented |

**Test as behavior, not arithmetic:**
1. Run the full pipeline end-to-end on the seeded data for all three cases (C011
   requires CASE-2025-08812 to have been run first, so its network is on disk for
   cross-case discovery).
2. Assert the resulting `AIRecommendation.decision` never lands on the "Never" column
   above, and that the compliance-guardrail-relevant hard facts hold (PEP-tier1 at
   hop≤1 present for C011).
3. Assert the structural facts hold (cycle exists and is DRA-corroborated for C002;
   supernode `member_count == 240` for C010; entity consolidation collapsed the two
   Crestline name variants into one `canonical_entity_id`; `cross_case_link_count >= 1`
   and the shared-entity label mentions Falkstone for C011).
4. Do **not** assert the exact decision, `ai_risk_score`, or confidence. If a prompt
   or model change shifts a marginal case by one notch but the "Never" constraint and
   structural facts still hold, the test should still pass.

Wire this as a `make calibrate` target that prints the live decision (and which engine
produced it — `model_used`) alongside the pass/fail checks — useful to *watch* during
development, but never to assert against directly.

---

## Base Collections — Seeded from Excel

These five collections are seeded once from `data/*.xlsx` and are the starting point.
Everything else in the "Low-Level Runtime Collections" section below is *derived* from
these at pipeline execution time — do not seed those from Excel.

### 1. CASES (38 fields — added `prev_case_flag`; `customer_lifetime_cases`/`customer_lifetime_sars` loosened to nullable)

| # | Field | Type | Nullable | Description |
|---|---|---|---|---|
| 1 | case_id | string | No | Primary key |
| 2 | customer_id | string | No | FK → customers |
| 3 | case_reference | string | No | Human-readable case reference |
| 4 | case_type | string | No | High-level classification, e.g. "AML Investigation" |
| 5 | case_subtype | string | No | Specific typology, e.g. "Circular Flow / Round-Trip" |
| 6 | case_source | string | No | DRA / Manual / System |
| 7 | case_priority | string | No | High / Medium / Low |
| 8 | case_jurisdiction | string | No | ISO 2-letter country code |
| 9 | case_open_date | date | No | |
| 10 | case_due_date | date | No | Regulatory/internal SLA deadline |
| 11 | case_close_date | date | Yes | Null while open |
| 12 | case_duration_days | int | Yes | Computed once closed |
| 13 | sla_breached_flag | bool | No | |
| 14 | dra_trigger_score | int | No | DRA score that triggered the case (0-100) |
| 15 | dra_trigger_score_band | string | No | High / Medium / Low |
| 16 | dra_trigger_date | date | No | |
| 17 | dra_model_version | string | No | e.g. "DRA-v4.2" |
| 18 | dra_lookback_days | int | No | Days of history DRA scored |
| 19 | dra_previous_score | int | Yes | Prior DRA score for same customer, for trend |
| 20 | dra_score_delta | int | Yes | Change from previous score |
| 21 | dra_primary_driver | string | Yes | Main component driving the score |
| 22 | total_alerts | int | No | Count of ALERTS rows under this case |
| 23 | review_period_start | date | No | Start of transaction review window |
| 24 | review_period_end | date | No | End of transaction review window |
| 25 | assigned_investigator_id | string | Yes | |
| 26 | assigned_team | string | Yes | |
| 27 | assigned_date | date | Yes | |
| 28 | escalated_flag | bool | No | |
| 29 | case_status | string | No | Open / Closed / Pending |
| 30 | investigator_decision | string | Yes | SAR / EDD / Dismiss / Pending |
| 31 | case_disposition | string | Yes | Final outcome narrative |
| 32 | sar_reference_number | string | Yes | Populated only if a SAR was filed |
| 33 | customer_lifetime_cases | int | **Yes** | Total cases ever raised for this customer — column absent from the current seed sheet entirely; relaxed to nullable rather than fabricating a value |
| 34 | customer_lifetime_sars | int | **Yes** | Total SARs ever filed for this customer — column present but blank on every current seed row |
| 35 | previous_case_id | string | Yes | Most recent prior case for this customer |
| 36 | prev_case_flag | bool | Yes | Whether `previous_case_id` denotes a real linked case. Captured for data fidelity only — not wired into any linkage logic; `list_cases_for_customer` already finds all of a customer's other cases regardless of this flag |
| 37 | created_at | datetime | No | |
| 38 | last_updated_at | datetime | No | |

**Design note:** network-derived signals (watchlist hits, pattern flags, composite
score, AI recommendation) are deliberately *not* on this collection — they don't exist
at case-creation time. They live on `case_network_summary` and `ai_recommendations`
(runtime collections below), populated later in the pipeline.

### 2. TRANSACTIONS (70 fields)

Counterparty fields sit flat on each transaction exactly as received in the payment
message (raw, unenriched) — enrichment lives separately in the runtime
`counterparty_enrichment` collection, never on this one.

| # | Field | Type | Nullable | Description |
|---|---|---|---|---|
| 1 | transaction_id | string | No | Primary key |
| 2 | customer_id | string | No | FK → customers (the HSBC subject who owns this record) |
| 3 | transaction_date | date | No | |
| 4 | transaction_time | time | No | |
| 5 | value_date | date | No | Settlement date |
| 6 | transaction_type | string | No | SWIFT / CHAPS / FASTER_PAYMENTS / SEPA / CASH / CARD / INTERNAL |
| 7 | transaction_channel | string | No | BRANCH / ONLINE / MOBILE / ATM / RELATIONSHIP_MANAGER |
| 8 | debit_credit_indicator | string | No | D or C |
| 9 | transaction_status | string | No | COMPLETED / PENDING / REJECTED / RETURNED |
| 10 | transaction_amount | decimal | No | Amount in transaction currency |
| 11 | transaction_currency | string | No | ISO 4217 |
| 12 | amount_usd | decimal | No | Converted to USD |
| 13 | exchange_rate | decimal | Yes | Null if already USD |
| 14 | exchange_rate_date | date | Yes | |
| 15 | charges_amount | decimal | Yes | |
| 16 | charges_currency | string | Yes | |
| 17 | cpy_name | string | No | Counterparty name as it appears in the payment message |
| 18 | cpy_account_number | string | Yes | Masked last 4 digits |
| 19 | cpy_bank_bic | string | Yes | |
| 20 | cpy_bank_name | string | Yes | Derived from BIC |
| 21 | cpy_bank_country | string | Yes | |
| 22 | cpy_account_country | string | Yes | |
| 23 | cpy_is_hsbc_customer | bool | No | Checked at ingestion |
| 24 | cpy_hsbc_customer_id | string | Yes | FK → customers, only if internal |
| 25 | originating_country | string | No | |
| 26 | destination_country | string | No | |
| 27 | intermediary_bank_bic | string | Yes | Correspondent bank |
| 28 | intermediary_bank_name | string | Yes | |
| 29 | intermediary_bank_country | string | Yes | |
| 30 | payment_route | string | Yes | DIRECT / CORRESPONDENT / INTERNAL |
| 31 | transaction_reference | string | Yes | Payment reference number |
| 32 | transaction_narrative | string | Yes | Free text from the payment message |
| 33 | narrative_language | string | Yes | |
| 34 | narrative_risk_keywords | string | Yes | Any risk keywords detected in narrative |
| 35 | high_value_flag | bool | No | Exceeds high-value threshold |
| 36 | round_number_flag | bool | No | Amount ends in 3+ zeros |
| 37 | high_risk_country_flag | bool | No | |
| 38 | fatf_blacklist_country_flag | bool | No | |
| 39 | fatf_greylist_country_flag | bool | No | |
| 40 | new_counterparty_flag | bool | No | First time seen for this customer |
| 41 | unusual_channel_flag | bool | No | |
| 42 | unusual_time_flag | bool | No | |
| 43 | cash_transaction_flag | bool | No | |
| 44 | threshold_proximity_flag | bool | No | Within 15% below reporting threshold |
| 45 | rejected_flag | bool | No | |
| 46 | rejection_reason | string | Yes | |
| 47 | swift_message_type | string | Yes | MT103 / MT202 / MT202COV |
| 48 | swift_uetr | string | Yes | SWIFT gpi unique end-to-end transaction reference |
| 49 | swift_sender_bic | string | Yes | |
| 50 | swift_receiver_bic | string | Yes | |
| 51 | ordering_institution | string | Yes | SWIFT Field 52 |
| 52 | ultimate_beneficiary | string | Yes | SWIFT Field 59 — may reveal true end destination |
| 53 | ultimate_beneficiary_country | string | Yes | |
| 54 | cash_transaction_type | string | Yes | DEPOSIT / WITHDRAWAL / EXCHANGE |
| 55 | cash_branch_id | string | Yes | |
| 56 | cash_branch_city | string | Yes | |
| 57 | cash_depositor_name | string | Yes | If not the account holder — key for structuring/smurfing |
| 58 | cash_depositor_id_type | string | Yes | |
| 59 | cash_depositor_id_number | string | Yes | Masked |
| 60 | internal_from_account | string | Yes | HSBC-to-HSBC only |
| 61 | internal_to_account | string | Yes | |
| 62 | internal_from_customer_id | string | Yes | FK → customers |
| 63 | internal_to_customer_id | string | Yes | FK → customers |
| 64 | belongs_to_pattern | bool | No | Detail lives in pattern_transaction_bridge (runtime) |
| 65 | pattern_count | int | No | |
| 66 | ingestion_timestamp | datetime | No | |
| 67 | source_system | string | No | SWIFT_GPI / FASTER_PAYMENTS / CORE_BANKING |
| 68 | created_at | datetime | No | |
| 69 | last_updated_at | datetime | No | |
| 70 | has_correspondent_leg | bool | No | True when a matching row exists in `correspondent_transactions` carrying the TRUE originator/beneficiary of this leg (only known via SWIFT gpi cover-payment tracking, not visible on this row's own `cpy_*` fields) |

### 3. CORRESPONDENT_TRANSACTIONS (25 fields)

One row per transaction flagged `has_correspondent_leg=True` on `transactions`,
revealing the true originator/beneficiary of a correspondent/cover payment leg that
HSBC does not see as an ordinary transaction row (the intermediate party is
typically not an HSBC customer) — only visible via SWIFT gpi cover-payment tracking.
This is how a circular flow like C002's Crestline → Bluepeak hop, or C011's Nordholm
→ Falkstone hop, becomes detectable at all.

| # | Field | Type | Nullable | Description |
|---|---|---|---|---|
| 1 | correspondent_txn_id | string | No | Primary key |
| 2 | source_transaction_id | string | No | FK → transactions (the flagged leg this reveals) |
| 3 | pattern_id | string | Yes | Seed-time hint only — patterns are generated at pipeline runtime, never trusted as a real FK |
| 4 | swift_uetr | string | Yes | SWIFT gpi unique end-to-end transaction reference |
| 5 | originator_name | string | No | True originator, as revealed by correspondent banking data |
| 6 | originator_account_number | string | Yes | Masked |
| 7 | originator_bank_bic | string | Yes | |
| 8 | originator_bank_name | string | Yes | |
| 9 | originator_bank_country | string | Yes | |
| 10 | originator_canonical_entity_id | string | Yes | Seed-time hint only — **not a trustworthy FK**; every consumer must re-resolve `originator_name` through entity consolidation like any other raw counterparty mention |
| 11 | beneficiary_name | string | No | True beneficiary |
| 12 | beneficiary_account_number | string | Yes | Masked |
| 13 | beneficiary_bank_bic | string | Yes | |
| 14 | beneficiary_bank_name | string | Yes | |
| 15 | beneficiary_bank_country | string | Yes | |
| 16 | beneficiary_canonical_entity_id | string | Yes | Same caveat as field 10 |
| 17 | transaction_date | date | No | |
| 18 | transaction_amount | decimal | No | |
| 19 | transaction_currency | string | No | |
| 20 | amount_usd | decimal | No | |
| 21 | swift_message_type | string | Yes | Typically MT202COV |
| 22 | transaction_narrative | string | Yes | |
| 23 | visibility_reason | string | Yes | e.g. `CORRESPONDENT_COVER_BOTH_LEGS_HSBC` |
| 24 | belongs_to_pattern | bool | No | |
| 25 | created_at | datetime | No | |

### 4. ALERTS (18 fields)

One row per DRA alert. A case can — and typically does — have more than one alert.

| # | Field | Type | Nullable | Description |
|---|---|---|---|---|
| 1 | alert_id | string | No | Primary key |
| 2 | case_id | string | No | FK → cases |
| 3 | customer_id | string | No | FK → customers |
| 4 | transaction_id | string | No | FK → transactions — the triggering transaction |
| 5 | alert_type | string | No | e.g. Structuring / Round-Trip / Sanctions / PEP |
| 6 | alert_source | string | No | DRA / Manual / System |
| 7 | alert_status | string | No | Open / Closed / Escalated |
| 8 | alert_score | int | No | DRA score for this specific alert |
| 9 | alert_date | date | No | |
| 10 | alert_narrative | string | No | Plain-language reason it fired |
| 11 | transaction_amount | decimal | No | Of the triggering transaction |
| 12 | transaction_currency | string | No | |
| 13 | transaction_date | date | No | Of the triggering transaction |
| 14 | counterparty_name | string | No | On the triggering transaction |
| 15 | counterparty_country | string | No | |
| 16 | rule_id | string | No | DRA rule that fired, e.g. RULE-STR-001 |
| 17 | rule_description | string | No | |
| 18 | created_at | datetime | No | |

### 5. CUSTOMERS (78 fields)

Covers both Individual and Corporate customers in a single collection — corporate-only
fields (43-78) are null for individuals, and individual-only fields (4-14) are null for
corporates. `customer_type` is the discriminator.

**Fields 1-42 — common to both types:**

| # | Field | Type | Nullable | Description |
|---|---|---|---|---|
| 1 | customer_id | string | No | Primary key |
| 2 | full_name | string | No | Individual legal name OR corporate legal entity name |
| 3 | customer_type | string | No | Individual / Corporate |
| 4 | date_of_birth | date | Yes | Individuals only |
| 5 | gender | string | Yes | Individuals only |
| 6 | nationality | string | No | |
| 7 | national_id_type | string | Yes | Individuals only — Passport / National ID / Driving Licence |
| 8 | national_id_number | string | Yes | Individuals only |
| 9 | country_of_residence | string | No | |
| 10 | city_of_residence | string | Yes | |
| 11 | residential_address | string | Yes | Individuals only |
| 12 | occupation | string | Yes | Individuals only |
| 13 | employer_name | string | Yes | Individuals only |
| 14 | annual_income_usd | decimal | Yes | Individuals only |
| 15 | source_of_wealth | string | No | |
| 16 | customer_segment | string | No | |
| 17 | onboarding_date | date | No | |
| 18 | onboarding_channel | string | No | |
| 19 | relationship_manager_id | string | Yes | |
| 20 | kyc_status | string | No | Active / Expired / Pending / Under Review |
| 21 | kyc_review_date | date | No | |
| 22 | kyc_next_due_date | date | No | |
| 23 | kyc_completeness_score | decimal | No | 0-100 |
| 24 | customer_risk_rating | string | No | High / Medium / Low |
| 25 | risk_rating_date | date | No | |
| 26 | pep_flag | bool | No | |
| 27 | pep_category | string | Yes | Direct / Associate / Family |
| 28 | pep_position | string | Yes | |
| 29 | pep_country | string | Yes | |
| 30 | sanctions_flag | bool | No | |
| 31 | adverse_media_flag | bool | No | |
| 32 | adverse_media_summary | string | Yes | |
| 33 | internal_watchlist_flag | bool | No | |
| 34 | account_open_date | date | No | |
| 35 | account_status | string | No | |
| 36 | relation_start_date | date | No | |
| 37 | relationship_status | string | No | Active / Exited / Dormant |
| 38 | relationship_end_date | date | Yes | |
| 39 | relationship_exit_date | date | Yes | |
| 40 | relationship_exit_reason | string | Yes | |
| 41 | created_at | datetime | No | |
| 42 | last_updated_at | datetime | No | |

**Fields 43-78 — corporate-only (null when customer_type = Individual):**

| # | Field | Type | Description |
|---|---|---|---|
| 43 | registration_number | string | |
| 44 | date_of_incorporation | date | |
| 45 | country_of_incorporation | string | |
| 46 | legal_entity_type | string | |
| 47 | registered_address | string | |
| 48 | registered_address_country | string | |
| 49 | registered_address_type | string | |
| 50 | operating_address | string | |
| 51 | operating_address_country | string | |
| 52 | address_mismatch_flag | bool | |
| 53 | industry_code | string | |
| 54 | industry_code_type | string | SIC / NAICS |
| 55 | business_description | string | |
| 56 | business_commenced_date | date | |
| 57 | annual_turnover_usd | decimal | |
| 58 | number_of_employees | int | |
| 59 | website | string | |
| 60 | number_of_directors | int | |
| 61 | director_names | string | |
| 62 | number_of_shareholders | int | |
| 63 | shareholder_names_and_pct | string | |
| 64 | ownership_structure_type | string | |
| 65 | ownership_transparency_flag | bool | |
| 66 | shell_company_flag | bool | |
| 67 | shell_company_score | decimal | 0-100 |
| 68 | shell_reason_no_employees | bool | |
| 69 | shell_reason_virtual_office | bool | |
| 70 | shell_reason_no_verifiable_revenue | bool | |
| 71 | shell_reason_newly_incorporated | bool | |
| 72 | shell_reason_secrecy_jurisdiction | bool | |
| 73 | shell_reason_no_online_presence | bool | |
| 74 | regulated_entity_flag | bool | |
| 75 | regulator_name | string | |
| 76 | license_number | string | |
| 77 | regulatory_sanction_flag | bool | |
| 78 | regulatory_sanction_detail | string | |

---

## Low-Level Collections — Populated During Pipeline Execution

These are **not seeded from Excel.** They start empty and are created/written to by the
backend modules as a case runs through the pipeline. Build them in this order, since
each depends on the one(s) above it:

| # | Collection | Populated by | Carries |
|---|---|---|---|
| 1 | `canonical_entities` | Entity Consolidator | Persistent entity registry. Every raw counterparty mention resolves to a stable `canonical_entity_id` via incremental Fellegi-Sunter matching against *existing* entries first. Persists **across cases** — this is what makes cross-case linkage possible. Must exist before network construction runs. |
| 2 | `counterparty_enrichment` | Counterparty Discovery & Enrichment | Per canonical entity: KYC/watchlist screening results, HSBC-internal vs external classification, World-Check-style hits |
| 3 | `patterns` | Pattern Detection | One row per detected multi-transaction pattern (structuring, circular flow, pass-through layering, etc.) |
| 4 | `pattern_transaction_bridge` | Pattern Detection | Many-to-many link: which transactions belong to which pattern, with role (Initiator / Hop_1 / Continuation / Completion) |
| 5 | `network_graph_nodes` | Network Construction, then Network Annotation | Every node in the graph — subject, 1st/2nd hop counterparties, prior-case links, visibility tier (Tier 1 visible / Tier 2 collapsed supernode); `llm_risk_level`/`llm_rationale` added by Network Annotation, additive over `pattern_participant` |
| 6 | `network_graph_edges` | Network Construction, then Network Annotation | Every edge — transaction/KYC/watchlist/prior-case links, aggregated where parallel, each carrying its transfer window (`first_transaction_date`/`last_transaction_date`); `llm_risk_level`/`llm_rationale` added by Network Annotation |
| 7 | `case_network_summary` | Network Intelligence Assembly | Objective structural facts only (watchlist hit count, pattern-type flags, tier counts, `prior_case_link_count`, `cross_case_link_count`) — no score, no band; populated only after the network is built, deliberately absent from CASES at creation time |
| 8 | `ai_recommendations` | AI Risk Decision Engine | SAR / EDD / Dismiss decision, confidence, self-assessed `ai_risk_score` (visualization only), executive summary, key evidence, and the specific `risky_entities`/`risky_edges` identified with a rationale each — from the LLM (temperature 0) or the deterministic fallback engine |
| 9 | `sar_filings` | AI Risk Decision Engine / investigator review | Only created when decision = SAR — the regulatory filing record (filing status, narrative, supporting transactions/entities, jurisdiction, regulator) |
| 10 | `audit_trail` | Every module | Full log of every computation and decision, for explainability and compliance review — the `network_intelligence_assembly` entry carries the full `CaseDossier` JSON (what was shown to the model) and the `ai_risk_assessment` entry carries the full decision output (what it decided and why) |

**Rule:** base seeding code must never create or touch these ten collections — they are
strictly runtime output, written only by pipeline modules as a case executes.
