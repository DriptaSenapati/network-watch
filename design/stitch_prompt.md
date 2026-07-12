# Google Stitch Prompt — Case Investigator UI

Design a web application for financial crime case investigators at a bank. The product
is an AI-assisted counterparty network intelligence and case investigation tool. It
takes a transaction-monitoring alert (a "case"), automatically maps out the customer's
network of counterparties, detects suspicious multi-transaction patterns, computes an
explainable risk score, and recommends whether to file a Suspicious Activity Report
(SAR), escalate to Enhanced Due Diligence (EDD), or dismiss the case — all before the
investigator even opens it. The investigator's job is to review, verify, drill into
evidence, and confirm or override the AI's recommendation quickly and defensibly.

Use natural, human-readable labels everywhere in the generated UI — plain title-case
words with spaces (e.g. "Due Date", "Alert Score", "Case Reference"). Never render a
raw field/variable name (snake_case, camelCase, or ALL_CAPS codes) directly as visible
UI text; translate every internal name into a clean label as described below.

## Primary user

A bank financial-crime case investigator. They handle a queue of dozens of cases under
regulatory SLA deadlines. They are not technical — no code, no query languages. They
are expert at reading financial narratives and need to justify every decision to an
auditor later. Their two biggest pains today: (1) manually piecing together a
counterparty's transaction network by cross-referencing spreadsheets takes hours, and
(2) once they have a view, it's hard to explain *why* something looks risky in a way
that survives audit review. This product should make network + evidence + "why"
visible in one glance, with drill-down for anyone who needs to check the underlying
math.

## Design principles

1. Triage speed first. An investigator opening a case should know within 3 seconds
   whether it's high-risk, and why, without reading anything.
2. Nothing is a black box. Every score, badge, and AI recommendation must have a
   visible "why" — a breakdown, a citation, a highlighted piece of evidence. This is a
   compliance product; unexplained numbers are not trustworthy in this domain.
3. Progressive disclosure. Default views are clean and summarized (top-tier signals,
   headline score, one-line AI rationale). Every summary element is clickable to
   expand into full supporting detail (raw transactions, score math, entity history).
4. The network graph is the centerpiece, not a decoration. It should be large,
   interactive, and legible — not a shrunk-down widget in a corner.
5. Calm, institutional, high-trust visual tone. This is not a consumer app — no
   playful illustration, no gradients-for-decoration. Think "control room," not
   "dashboard toy."

## Brand & visual theme

Bank brand palette (used ONLY for navigation chrome, primary buttons, logo, links,
selected-tab state — never for risk signaling):
- Brand Red: #DB0011 — primary actions, active nav item, logo mark
- Ink Black: #1A1A1A — primary text, header background option
- White: #FFFFFF — primary surface
- Neutral greys: #F5F6F7 (page background), #E8E9EB (borders/dividers),
  #6B6F76 (secondary text), #9AA0A6 (disabled/placeholder)

Do NOT reproduce the real bank's hexagon logo or wordmark. Use a generic abstract mark
in the brand colors instead — e.g. a simple shield, network-node, or interlocking-hex
icon — paired with a plain product name in the nav bar. This is a concept/demo build,
not an official bank deliverable, so the mark must be original, not a trademark
reproduction.

Design a single light theme only. Do not generate a dark-mode variant.

Semantic risk palette (used ONLY for score bands, recommendation badges, alert flags —
kept visually distinct from brand red so "urgent brand color" and "SAR-critical" are
never confused; pair every color signal with an icon + text label, never color alone,
for colorblind accessibility):
- SAR / Critical: deep crimson #B3121B with a filled warning-triangle icon
- EDD / Elevated: amber #B8720A with a filled circle icon
- Dismiss / Clear: forest green #1E7B34 with a filled check icon
- Watchlist/sanctions hard-flag accent: violet #6B3FA0 (visually distinct from the
  above three so a sanctions hit never gets mistaken for a generic SAR badge)

Typography: **Inter** (weights 400/500/600/700) for all UI text — no serif, no
decorative fonts. Use tabular (fixed-width) figures for all scores/amounts/dates so
numbers align cleanly in tables and score panels.

Layout: desktop-first (design at 1440px, must remain usable down to 1280px). This is a
workstation tool, not a mobile app — do not design a mobile nav pattern. Dense
information layout is fine and expected; investigators prefer data density over
whitespace, as long as hierarchy stays clear.

## User flow

Design for two investigator modes, not one linear path: a **fast triage path** for
cases that are clearly clean, and a **deep investigation path** for cases that need
real digging. The screens below must support both — don't force every case through
every tab in a fixed sequence.

1. **Entry — Case Queue.** The investigator's default landing screen. They scan by
   priority/SLA, or arrive via a direct link to one case (e.g. from a notification).

2. **Case Overview loads first, always.** Selecting a case always lands on Overview,
   never straight into the graph or a tab — the header's score gauge + AI
   Recommendation badge + one-line rationale must be the very first thing seen, so a
   3-second triage judgment is possible before anything else is clicked.

3. **The Investigation Hub is non-linear.** From Overview, the tabs — Network,
   Patterns, Score Breakdown, Transactions, AI Recommendation, Audit Trail — are a
   hub the investigator jumps between in any order, not a wizard with a fixed
   sequence. Every one of them cross-links directly to the others (a pattern card
   links to its nodes on the graph; a score component links to the entity that
   produced it; a graph edge links to its transactions), so the investigator can
   follow a thread of evidence without hunting for the right tab. Copilot is
   reachable from every screen in this hub as an overlay, without navigating away or
   losing scroll position.
   - **Fast path:** a case with an obviously clean AI Recommendation (Dismiss, no
     flags, no patterns) can be closed straight from Overview + AI Recommendation
     with a one-line justification, without ever opening the Network tab.
   - **Deep path:** a SAR-leaning or ambiguous case pulls the investigator through
     Network → Patterns → Score Breakdown → Transactions, verifying each claim the
     AI Recommendation makes before acting on it.

4. **Decision point — AI Recommendation panel.** Every path converges here. Two
   actions: **Confirm Recommendation** (proceeds with the AI's decision) or
   **Override Decision** (opens a reason-code + justification modal; the overridden
   decision then drives the next step instead).

5. **Decision branches:**
   - **SAR** → SAR Filing screen (pre-populated review) → confirmation-gated Submit
     → case marked Filed.
   - **EDD** → lightweight confirmation (assign follow-up / due date) → case marked
     EDD-Pending.
   - **Dismiss** → lightweight confirmation requiring a one-line justification (still
     audit-relevant, just lower ceremony than SAR) → case marked Dismissed.

6. **Closure → Next Case.** After any of the three branches completes, offer a
   prominent "Next Case" action that jumps directly to the next highest-priority case
   in the queue, not back to the queue list — investigators processing dozens of
   cases a day shouldn't have to re-scan and re-click every time.

7. **Interruption is safe.** If an investigator leaves a case mid-review, it shows as
   "In Progress" in the Case Queue, and re-opening it returns to the last tab they
   had open, not back to Overview — no re-orientation cost for a case they've already
   started.

8. **Audit Trail and Copilot are exits from the flow, not part of it.** Both are
   reachable at any point without interrupting or resetting the investigator's place
   in the case — Audit Trail is read-only reference, Copilot is a transient overlay.

## Screens to design

### 1. Case Queue (landing screen)
A sortable, filterable table of assigned cases. Columns: **Case ID**, **Customer**,
**Priority** (High/Medium/Low chip), **Alert Score Band** (High/Medium/Low), **Due
Date** with an SLA countdown pill that turns amber/red as it nears breach, **Status**,
**AI Recommendation** (once the pipeline has run — SAR/EDD/Dismiss badge using the
semantic palette above), **Assigned To**. Filters: status, priority, decision,
SLA-at-risk toggle. A prominent search bar (by case ID or customer name). Empty state
and "pipeline still running" loading state for cases not yet processed.

### 2. Case Overview (case detail header — persistent across all case sub-tabs)
A sticky header showing: **Case Reference**, customer name + type (Individual/
Corporate) + a small photo/initials avatar, **Case Type**, jurisdiction flag, **Alert
Score** with band, SLA due-date countdown, and — most prominently — the composite risk
score as a large radial/gauge meter (0–100) colored by band, next to the AI
Recommendation badge (SAR/EDD/Dismiss) with a one-line plain-English summary sentence.
Tabs below the header: Overview | Network | Patterns | Score Breakdown | AI
Recommendation | Transactions | Copilot | Audit Trail.

### 3. Network Graph (the centerpiece screen)
A large, full-width interactive force-directed / hierarchical graph canvas.
- Subject node visually distinct (larger, center, brand-colored ring).
- 1st-degree and 2nd-degree connections rendered with visible hop distance (e.g.
  concentric rings or distance-based layout), labeled in the legend as "Direct
  Counterparty" / "Second-Degree Counterparty".
- Node styling encodes risk: a colored ring/badge per entity type (Individual,
  Corporate, Prior Case, etc.) and any watchlist/PEP/sanctions flag (violet accent),
  size scaled by entity risk score.
- Collapsed low-materiality clusters render as a single dashed-border node labeled
  like "+14 Low-Risk Retail Counterparties · $23,400" with a subtle "expand"
  affordance (click to explode into member list, no page reload).
- Edges: thickness scaled by transaction count/amount; parallel transactions already
  aggregated into one edge. A dotted edge style specifically for links to prior-case
  nodes, labeled "Prior Case Link" in the legend. Cycles (e.g. a 3-node circular flow
  back to the subject) should be visually traceable, not overlapping unreadably —
  consider a subtle animated flow direction or arrowheads.
- Hovering a node shows a compact tooltip (name, entity type, risk score, flags).
  Clicking a node opens a right-side detail drawer with full entity info, screening
  results (KYC status, watchlist hits), and its transactions. Clicking an edge opens a
  transaction drill-down list (Transaction ID, Date, Amount, Currency, Channel, and
  any risk flags per transaction).
- A left-side control panel: toggle visibility tiers, a 6-month lookback timeline
  slider, "Expand Network" button per selected node, and a legend explaining every
  node/edge visual encoding on screen (critical for auditability — never make
  investigators guess what a color or line style means).

### 4. Pattern Detection Panel
A card list, one per detected pattern (labeled plainly: **Circular Flow**,
**Structuring**, **Pass-Through Layering**, **Mule Fan-In**, **Cross-Case Link**).
Each card: pattern type icon + label, a mini sequence diagram or badge trail showing
the transaction roles (**Initiator → Hop 1 → Completion**), whether it's corroborated
by the original alert (a small "Confirmed by Alert" badge), the pattern's contribution
to the overall structure score, and a "View on Graph" button that jumps back to the
Network tab with the involved nodes/edges highlighted and everything else dimmed.

### 5. Score Breakdown Panel
The single most important trust-building screen — this must look rigorous, like an
audit worksheet, not a marketing dashboard. Three-level layout:
- **Entity Scores**: a table of every entity with its individual signal
  contributions (Sanctions Match, PEP Status, Adverse Media, Prior Case History, KYC
  Gap, etc.) shown as a stacked horizontal bar per entity, each segment labeled and
  color-coded, summing to the entity's total score (capped at 100, with a visible
  "Floor Applied" indicator when a hard flag overrides the additive sum).
- **Network-Adjusted Contribution**: show hop-distance decay applied per entity, with
  decay-exempt entities (e.g. sanctions hits close to the subject, pattern
  participants) visually flagged as "No Decay Applied — Full Weight Retained."
- **Composite Score**: a formula-style breakdown card showing each weighted component
  — labeled plainly as **Subject Risk**, **Highest Single Contribution**, **Top
  Contributors (Average)**, and **Network Structure** — stacking up to the final
  composite score, plus any bonus points added on top (e.g. "Sanctions Within One
  Hop"), ending in the final gauge and band.
- Every number here must be traceable — clicking any component scrolls/links to the
  entity or pattern that produced it.

### 6. AI Recommendation Panel
A clear decision card: large SAR/EDD/Dismiss badge, a confidence indicator, and a
plain-language narrative paragraph generated by the AI that explicitly cites the score
breakdown (e.g. "driven primarily by a circular flow confirmed by the original alert,
closing within 9 days..."). Below the narrative, the specific evidence it cited should
be shown as linked chips (jump to the relevant pattern/entity/transaction).
Investigator actions at the bottom: "Confirm Recommendation," "Override Decision"
(opens a reason-code + free-text justification field — this override and its reason
must be clearly framed as going into the permanent audit trail), and "File SAR" (only
visible/enabled when the decision is SAR).

### 7. SAR Filing Screen (only reachable when the decision is SAR)
A review-and-submit form: supporting transactions and entities listed for final
review, jurisdiction and regulator fields, narrative editable by the investigator
before submission, and a clear "Submit Filing" primary action with a confirmation
step (this is a regulatory action — design the confirmation dialog to feel
appropriately weighty, not a casual modal).

### 8. Transactions Tab
A dense, sortable/filterable data table of the case's transactions within the review
window, with columns **Date**, **Counterparty**, **Amount**, **Currency**,
**Channel**, **Type**, and inline risk-flag chips (labeled plainly: "High Value",
"Round Number", "High-Risk Country", "Near Reporting Threshold", "Cash Transaction",
etc.) and a "Part of Pattern" indicator linking back to the Patterns tab. Support
quick filtering by counterparty, date range, and flag type.

### 9. Copilot (conversational panel, available from any case tab)
Collapsed by default to a small floating icon/tab docked to the right edge (labeled
"Ask Copilot" or similar), so the network graph and score panels get full space by
default. Clicking it slides out a chat panel over the right portion of the screen.
Investigator types natural-language questions ("Why was this flagged?" "Show me all
transactions with this counterparty in the last 3 months"). Responses render as chat
bubbles that can contain inline rich elements — a small embedded score chip, a mini
transaction table, or a "View on Graph" link — not just plain text, so the copilot can
point directly at evidence already on screen. Clearly label this as AI-generated with
a subtle distinct styling (e.g. a small assistant avatar/icon) so it's never confused
with investigator-authored case notes. Design both the collapsed icon state and the
expanded panel state.

### 10. Audit Trail Tab
A simple reverse-chronological timeline/log view: every pipeline computation and
investigator action (override, filing, note) as timestamped entries, each expandable
to show the full recorded detail. This screen should look plain and unstyled/formal on
purpose — like a log, not a designed feature — to reinforce that it's a faithful
record, not a presentation layer.

## Interaction notes

- Every score, badge, and AI statement is clickable and leads to its evidence — design
  this as a first-class navigation pattern (e.g. consistent underline-on-hover or a
  small "i" affordance), not a hidden feature.
- Loading states matter: the pipeline can take a few seconds to run per case — show a
  clear "Analyzing Case Network..." state with step indicators ("Consolidating
  Entities" → "Screening" → "Detecting Patterns" → "Building Network" → "Scoring" →
  "Generating Recommendation"), not a generic spinner, so investigators trust the
  system is doing real analytical work.
- Keep destructive/high-consequence actions (override, SAR submission) visually and
  interactively distinct from routine navigation — larger confirmation steps, no
  one-click submits.

## Placeholder content

Use generic, clearly fictional placeholder data throughout — company names like "Acme
Trading Ltd", "Northfield Holdings", "Vendor Three LLC", generic individual names, and
round placeholder amounts/dates. Do not use real bank data or reference any specific
real company. The mockups should read as a believable but obviously anonymized case,
not a real investigation.

## Deliverable

Generate high-fidelity desktop screens for all 10 views above, a shared left-nav +
case-header component used across the case-detail tabs, and a small component library
preview (score gauge, risk badges, entity node styles, pattern card, chat bubble) so
the visual system is consistent across every screen.
