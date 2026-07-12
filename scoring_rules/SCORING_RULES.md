# Scoring Engine — Rules Reference

All numbers live in `config/scoring_config.yaml`, versioned (`config_version: "v2-calibrated"`). Nothing here is hardcoded in code — weights, thresholds, and signal values are all config-driven.

---

## Level 1 — Entity Score (0–100)

```
entity_score = min(100, Σ signal contributions)
```

All signals are **additive**, except sanctions, which sets a **floor of 90** rather than adding.

| Signal | Value |
|---|---|
| Sanctions | floor = 90 (not additive — sets score to at least 90) |
| PEP tier 1 | +50 |
| PEP tier 2 | +35 |
| Internal watchlist | +30 |
| Adverse media — high | +25 |
| Adverse media — medium | +15 |
| Adverse media — low | +10 |
| Prior case base | +20 (scaled by disposition weight, see below) |
| FATF blacklist country | +25 |
| FATF greylist country | +15 |
| KYC gap | +10 |
| Cash intensity anomaly | +15 |
| Unexplained volume | +15 |
| Pattern participant | +35 |

**Prior case disposition weights** (multiply the prior-case-base signal):

| Disposition | Weight |
|---|---|
| SAR_FILED | 1.0 |
| ESCALATED | 0.7 |
| DISMISSED | 0.1 |

A prior dismissal barely counts toward the entity score; a prior filed SAR counts in full.

---

## Level 2 — Network-Adjusted Contribution

```
contribution = max(entity_score × 0.6^hop, hard_flag_floor if hard-flagged else 0)
hard_flag_floor = 40
hop_decay_base = 0.6
```

Each additional hop from the subject discounts an entity's score: hop 1 keeps 60%, hop 2 keeps 36%, hop 3 keeps 21.6%, etc.

**Decay-exempt** entities skip the hop discount entirely and carry their full `entity_score` regardless of distance:
- Sanctions hit at hop ≤ 1
- Pattern participants (any hop)

**Why the exemption exists:** hop decay is meant to discount distant, loosely-connected entities. A genuine sanctions hit or a structurally-implicated pattern participant is direct evidence, not weak secondhand signal — without the exemption, hop-distance decay could pull a real sanctions hit below the SAR band, which would be a modeling bug, not a feature.

**Note:** "decay-exempt" does not by itself mean an entity has a sanctions/PEP hit. It fires on *either* trigger (hard-flag or pattern membership) — an entity can be fully decay-exempt purely from pattern participation, with a clean watchlist record otherwise. Check the entity's discrete signal breakdown (e.g. `Sanctions Hit`, `PEP Match`) to know which trigger actually applied.

---

## Structure Score (0–100)

```
structure_score = min(100, max_pattern_weight + 0.5 × Σ(other pattern weights) + dra_corroboration + dra_score × 15)
```

| Pattern type | Weight |
|---|---|
| Circular flow | 70 |
| Structuring | 65 |
| Pass-through | 55 |
| Mule fan-in | 55 |
| Cross-case | 45 |

- **DRA corroboration factor:** `0.5 × matched pattern's weight` — DRA's typology tag adds half-credit on top of the graph-detected pattern.
- **DRA standalone factor:** `dra_score (0–1) × 15` — a flat bonus for DRA's own alert score, independent of whether a graph-derived pattern was also found.

DRA typology tags and scores are treated as **inputs to layer on top**, never re-derived — the Pattern Detection module ingests DRA signals rather than duplicating DRA's own work.

---

## Level 3 — Composite Case Score

```
composite = w1 × subject_entity_score
          + w2 × max_contribution
          + w3 × top3_mean_contribution
          + w4 × structure_score
          + Σ case_bonuses
```
clamped to 100 (`composite_score = min(100, raw_composite)`).

| Weight | Value | Meaning |
|---|---|---|
| `w1_subject` | 0.25 | subject's own entity score |
| `w2_max_contribution` | 0.30 | single riskiest counterparty in the network |
| `w3_top3_mean` | 0.15 | mean of top-3 counterparty contributions (breadth) |
| `w4_structure` | 0.30 | pattern/structure score |

**Why max + top3-mean, not a plain average:** a plain mean across all counterparties would dilute a single sanctioned entity among many clean ones. A pure max would ignore breadth of risk entirely (a network with 5 moderately risky counterparties vs. 1 would score identically). Together, `w2` and `w3` capture both "how bad is the single worst hit" and "how widely dirty is this network."

---

## Case Bonuses

Flat additive points on top of the four weighted components — **not** scaled by any weight.

| Bonus | Trigger | Value |
|---|---|---|
| `sanctions_hop_le_1` | Any entity within 1 hop of the subject has a sanctions hit | +25 |
| `pep_tier1_hop_le_1` | Any entity within 1 hop of the subject is a tier-1 PEP | +15 |

These exist as a **binary proximity trigger**, separate from the degree-based weighted components. A sanctioned entity's own risk already flows into the composite via `w2_max_contribution` (as its decay-exempt contribution) — the case bonus is *additional* weight specifically for the subject's proximity to a hard-flagged entity, on top of whatever that entity already contributed through the normal channel.

---

## Bands & Overrides

```
SAR      ≥ 65
EDD      40–64
Dismiss  < 40
```

**Overrides** — force a minimum band regardless of the raw composite number:

| Override | Effect |
|---|---|
| `MIN_EDD_SANCTIONS_HOP1` | Sanctions hit within 1 hop → case cannot fall below EDD |
| `MIN_EDD_PEP_TIER1_HOP1` | Tier-1 PEP within 1 hop → case cannot fall below EDD |

These act as a backstop: even in an edge case where the composite arithmetic alone lands below 40, a close-proximity hard-flag guarantees at least an EDD recommendation.

---

## Other Config Parameters

| Parameter | Value | Meaning |
|---|---|---|
| `hop_decay_base` | 0.6 | base of the hop-decay exponent |
| `hard_flag_floor` | 40 | minimum contribution for a hard-flagged entity, even after decay |
| `prior_case_lookback_months` | 12 | window for considering prior case history |
| `history_lookback_months` | 6 | window for behavioral history signals |
| `hop2_expansion_threshold` | 50 | network only expands to hop 2 if a hop-1 entity's contribution ≥ this value |

---

## Worked Example — C002 (Meridian Impex Ltd)

| Component | Weight | Input Value | Weighted Result |
|---|---|---|---|
| Subject Risk | 0.25 | 62.5 | 15.6 |
| Highest Single Contribution | 0.30 | 50 | 15 |
| Top Contributors (avg of top 3) | 0.15 | 33.3 | 5 |
| Network Structure | 0.30 | 100 | 30 |

```
raw composite = 65.6
composite_score = min(100, 65.6) = 66
```

**Band:** 66 ≥ 65 → **SAR**

Entity signal breakdown (Meridian, subject, hop 0):
- Pattern Participant: +35
- Prior Case Base: +13
- Unexplained Volume: +15
- `entity_score = min(100, 63) = 63`
- No hard-flag hit (no sanctions/PEP/watchlist signal present) — the "decay-exempt" tag here is driven by `Pattern Participant`, and is moot at hop 0 regardless since `0.6^0 = 1.00`.
