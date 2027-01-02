# Wave C isolated paper-only A/B matrix

Status: **pre-registered experiment plan, docs only**. Base commit `2a6bedca`
(`main`, package version `0.31.2`). This document changes no engine code, no
config file, no profile, and no live deployment. Every config key named here was
verified against `engine/config/` at that commit; Section 12 records the keys
that do **not** exist yet.

## 1. Scope and the one rule that outranks the others

The live book runs `v0.31.2` and is **frozen for the duration of this matrix**.
No live profile, live `.env`, live `config.toml`, DB sidecar or running daemon is
touched by any arm. Arms exist only as paper instances with their own config
directory. A knob that proves out here still needs the promotion gates in
Section 9 before anyone writes it into a live profile — promotion is a separate,
reviewed change, not the last step of this matrix.

Why freeze: the live book is the baseline the arms are supposed to be compared
*against*, and a live edit would move the benchmark under the measurement. It
would also spend real capital on unproven settings, which is the exact inversion
of "paper first" that `AGENTS.md` requires.

## 2. Isolation protocol

| Requirement | How |
| --- | --- |
| Paper only | `PAPER_TRADING=true` in every arm, no wallet key loaded |
| One identity per arm | a separate config dir per arm via `PRISM_CONFIG_DIR` (one config dir = one wallet/identity) |
| One ledger per arm | a separate **data dir AND database path** per arm via `PRISM_DATA_DIR` and `SQLITE_DB_PATH`, both set explicitly |
| Same virtual capital | identical `PAPER_PORTFOLIO_USD` in every arm, so per-close percentages are comparable |
| Same measurement window | all arms started within one hour of each other; the analysis window is a UTC calendar range fixed before start |
| Same harness universe | the same nonempty pool universe and cadence block in every arm (Section 2.2) |
| No mid-arm edits | an arm's config is frozen at start; a correction restarts that arm under a new `-r2` name and the old run is reported, never rewritten |
| No arm deletes | losing and aborted runs stay in the table with their close counts |

An arm that cannot reach `PAPER_TRADING=true` and cannot show three distinct,
non-live paths (config dir, data dir, DB file) does not run.

### 2.1 The config dir is not the ledger

`PRISM_CONFIG_DIR` alone does not isolate the book. Path resolution
(`engine/paths.ts`) derives a paired data dir from the config dir's basename
(`~/.config/prism-<name>` → `~/.local/share/prism-<name>`) but falls back to
the shared legacy data dir when that paired dir does not exist yet **and** the
legacy one does. `SQLITE_DB_PATH` and `PRISM_DATA_DIR` override the derived
paths outright, so an inherited value from the operator's shell silently points
every arm at one database.

Therefore every arm sets, explicitly and per arm:

```
PRISM_CONFIG_DIR=~/.config/prism-ab-<arm>
PRISM_DATA_DIR=~/.local/share/prism-ab-<arm>
SQLITE_DB_PATH=~/.local/share/prism-ab-<arm>/prism.db
```

and before the first cycle confirms: the three paths resolve to the arm's own
directory, the DB file is not the live book's, the data dir exists (so the
pairing branch, not the legacy fallback, applies), and `PRISM_DATA_DIR` /
`SQLITE_DB_PATH` are exported by the arm's own launcher rather than inherited.
These are identity paths, not strategy knobs, so they are the one exception to
"the arm's config is frozen at start": a wrong path is fixed and the arm
restarts from zero.

### 2.2 The harness universe must be nonempty in every arm

The shipped `profiles/default.toml` sets `MARKET_SCAN_ENABLED=false` and
`ENABLE_POOL_DISCOVERY=false` with an empty `WATCHLIST_POOLS`. With nothing
overridden, the scan set is empty every cycle and the engine logs "No pools
configured — skipping cycle", so a literal default-profile control produces zero
closes and cannot be a denominator.

The matrix therefore fixes one **harness block**, identical in every arm
including the control:

```
MARKET_SCAN_ENABLED=true
MARKET_SCAN_TOP_K=<same value in every arm>
MIN_POOL_TVL_USD=<same value in every arm>
SCAN_INTERVAL_MS=<same value in every arm>
```

This is the measurement apparatus, not a treatment: it is what makes the arms
comparable at all. The control is the default profile **plus this block and
nothing else**, and every treatment arm is the same profile plus the same block
plus its own keys. A fixed `WATCHLIST_POOLS` may replace the market scan if and
only if it is the same list in every arm — a curated list shared across arms is
still a valid universe; a list that differs per arm is a second treatment.

## 3. Arms at a glance

| Arm | Intent | Status | Keys that actually change |
| --- | --- | --- | --- |
| 1 | baseline control — live-mirror paper profile | runnable today | none beyond the shared harness block |
| 2 | hold-time + LVR/toxic-gap + dynamic-fee + per-token cap | runnable today | `MAX_POSITION_AGE_MS`, `MIN_FEE_TO_LVR_RATIO`, `TOXIC_GAP_ENABLED`, `DYNAMIC_FEE_REGIME_ENABLED`, `MAX_POSITIONS_PER_TOKEN` |
| 3 | below-spot BidAsk + Wave A G1/G4/G5 | switch, G1 and G5 are runnable today; G4 remains **pending Wave A merge** | `NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED`, `NORMAL_BIDASK_MAX_HOLD_HOURS`, `NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS`, `MAX_REBALANCES_PER_POSITION` (+1 reserved name, Section 12) |
| 4 | dynamic scaling D1-D4 (size/allocator/router/Kelly) | **pending Track 2 merge**; only the Kelly slice is runnable today | `KELLY_SIZING_ENABLED`, `KELLY_FRACTION_MULTIPLIER` |

Arms 3 and 4 are listed so the matrix is pre-registered as a whole. They may not
be started early: an arm whose knobs do not exist yet cannot be evaluated, and
inventing a substitute key mid-run is how a matrix turns into folklore.

## 4. Arm 1 — baseline control

The control is the shipped `profiles/default.toml` (code defaults) plus the
harness block from Section 2.2 and **no strategy keys of its own**. Nothing
else is changed, so this arm tracks what the live book would do on paper once it
has a universe to trade.

Its job is to answer "did the bundle beat doing nothing", so it must never be
retuned to look better, and it must keep running while later arms start. A
control that stops when an arm starts leaves the arm without a denominator.

## 5. Arm 2 — hold-time, LVR, toxic gap, dynamic fee, per-token cap

All five keys exist at `2a6bedca`. Arm values:

```
MAX_POSITION_AGE_MS=172800000        # 48h hard age backstop (default 7d)
MIN_FEE_TO_LVR_RATIO=1.2             # [lvr-gate] ENTER hurdle (default 0 = off)
TOXIC_GAP_ENABLED=true               # shadow signal only (see below)
DYNAMIC_FEE_REGIME_ENABLED=true      # burst damper + [fee-death] (default false)
MAX_POSITIONS_PER_TOKEN=2            # cross-pool per-token cap (default 0 = off)
```

| Key | Type / bounds | Default | What it changes | Bound at |
| --- | --- | --- | --- | --- |
| `MAX_POSITION_AGE_MS` | number, clamped `[3_600_000, 2_592_000_000]`, `0` disables | `604800000` (7d) | hard age backstop, independent of measured-fee status | `engine/config/sections/market-scan.ts` |
| `MIN_FEE_TO_LVR_RATIO` | number `0`-`20` | `0` (off) | rejects an ENTER when measured daily fee yield cannot cover the band's continuous LVR this many times (`[lvr-gate]`); unmeasured/modeled fees fail open | `engine/config/sections/strategy.ts`, `engine/lvr-model.ts` |
| `TOXIC_GAP_ENABLED` | boolean | `false` | per-pool price-vs-Jupiter-reference gap signal | `engine/config/sections/launch-venues.ts`, `engine/toxic-gap.ts` |
| `DYNAMIC_FEE_REGIME_ENABLED` | boolean | `false` | per-pool self-p95 burst damper on ENTER plus a `[fee-death]` EXIT for mature held positions | `engine/config/sections/launch-venues.ts`, `engine/cycle/dynamic-fee-regime.ts` |
| `MAX_POSITIONS_PER_TOKEN` | integer `0`-`50` | `0` (off) | caps open positions backed by the same non-major token across *different* pools; SOL and `STABLECOIN_MINTS` exempt; ENTER-only | `engine/config/sections/strategy.ts`, `engine/per-token-position-cap.ts` |

### 5.1 What this arm can and cannot tell us

- **`TOXIC_GAP_ENABLED` is instrumentation, not treatment.** It is documented as
  shadow-only logging that "never gates execution", so it cannot move a single
  decision. It is in the arm to collect the signal beside a known config, and any
  lift this arm shows must never be attributed to it.
- **The remaining four keys all act on admission or on hold length**, i.e. this
  is a strictly-more-restrictive bundle: fewer entries (LVR hurdle, burst damper,
  per-token cap) and shorter holds (48h backstop, fee-death exit). The honest
  hypothesis is "same or better expectancy on fewer, cleaner trades", not "more
  trades".
- **The bundle is not attributable.** With four acting knobs an arm win does not
  say which one earned it. This matrix therefore licenses at most one follow-up:
  a single-knob arm for the knob the data most implicates, run against the same
  control. Shipping a bundle because it won is exactly the failure mode
  Section 11 exists to prevent.
- **`MIN_FEE_TO_LVR_RATIO` band.** `1.2` is the primary value. `1.5` is a
  separate follow-up arm, never a mid-run change; switching the ratio inside a
  run silently splits the arm into two populations that will be reported as one.

## 6. Arm 3 — below-spot BidAsk, plus pending Wave A knobs

The enable switch exists today and defaults off, so the arm is byte-identical to
the control until it is set:

```
NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED=true
NORMAL_BIDASK_MAX_HOLD_HOURS=24        # unfilled-bid timebox; default 0 = off
NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS=24 # filled, still-below-band time stop; default 0 = off
```

Both timeboxes belong in the block, not in the prose: they default to `0`
(off), so an operator who copies only the enable switch runs a different arm —
resting bids that never time out and starve `MAX_OPEN_POSITIONS`, plus filled
bids that can sit below their band indefinitely — and the no-mid-run-edit rule
then forces a restart to fix it.

On a non-major, SOL-quoted pool this plans a 100%-SOL `bidask` band wholly below
the active bin, stamps `positionMode: "normal-bidask"`, and hands the position to
the resting-bid lifecycle (`engine/normal-bidask-entry.ts`,
`engine/normal-bidask-lifecycle.ts`). A non-SOL quote is skipped with an audited
`[normal-bidask]` reason rather than silently centered, so on USDC-quoted pools
this arm simply takes fewer entries.

**Pending Wave A merge (do not set these until the keys exist on `main`):**

| Brief says | Reality at `2a6bedca` | Plan |
| --- | --- | --- |
| `NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS=24` | **now shipped (Wave A G1)** as a distinct key (hours, `0`-`168`, `0` = off). It timeboxes a FILLED bid that is still strictly below its band and never one that recovered into/above it; `NORMAL_BIDASK_MAX_HOLD_HOURS` remains the UNFILLED timebox | set both at `24` in the arm block (Section 6) |
| `MARKET_SCAN_MIN_BASE_FEE_PCT=2` | **not a key in this repo.** The base-fee floors that exist are lane-scoped: `HOT_WINDOW_MIN_BASE_FEE_PCT`, `LAUNCH_SCAN_MIN_BASE_FEE_PCT`, `DLMM_PRO_PAPER_MIN_BASE_FEE_PCT`, `DLMM_PRO_LIVE_MIN_BASE_FEE_PCT` | reserved for Wave A G4; confirm the exact shipped name and lane scope before use |
| `MAX_REBALANCES_PER_POSITION=5` | **shipped (Wave A G5)** as a lifetime per-position REBALANCE-ledger count cap (integer `0`-`1000`, `0` = off). Only a REBALANCE whose recorded `REBALANCE` rows reached the cap is blocked (audited `[max-rebalances]`); EXIT stays sovereign | add it to the arm block at `5` when the arm starts — `0` (default) keeps the control byte-identical |

The absent name stays out of this doc's runnable block on purpose. A
pre-registered matrix that names a knob the binary silently ignores would produce
an "arm" identical to the control and a false null result. When Wave A lands, add
the verified names here first, then start the arm.

The cheap, safe part of Arm 3 is therefore available now (the enable switch plus
the unfilled-bid timebox and the G1 filled time stop, each at the arm's own
`24`), while G4 waits for its real key and G5's verified name is recorded
above for the arm block.

## 7. Arm 4 — dynamic scaling, pending Track 2

Track 2 (self-adapting size, allocator, router, Kelly) is not mergeable into this
matrix yet: of the D1-D4 knobs, only the Kelly slice exists at `2a6bedca`
(`KELLY_SIZING_ENABLED`, default `false`; `KELLY_FRACTION_MULTIPLIER`, default
`0.25`, clamped `0.05`-`0.5`). Sizing mode itself is `ENTRY_SIZING_MODE`
(`slot-aware` | `wallet-fraction`, default `wallet-fraction`), which is an
operator decision, not a research knob.

Arm 4 is registered as a **shadow arm**: it runs on paper and is measured, never
promoted, and its outputs are compared against Arm 1 with the same gates. A
shadow arm that changes allocation across arms is not a shadow arm — if a future
D-knob moves ticket size, it gets its own arm and its own control, because size
changes confound every per-close percentage in the matrix.

`KELLY_SIZING_ENABLED=true` is safe to run on its own today: below 20 priced
closes the multiplier is exactly `1`, and the multiplier never exceeds `1`, so it
can only throttle size, never raise it above `MAX_ENTRY_SIZE_USD`.

## 8. Measurement surfaces

Every arm is read from its own config dir; nothing is aggregated by hand.

| Question | Command |
| --- | --- |
| per-close rows the gates consume (pool, deposit, realized PnL, close time) | `prism portfolio history --json` |
| aggregate blocks: win rate, fees, distribution, epochs, scorecards | `prism report --json` |
| per-rule / per-pool attribution, hold buckets | `prism forensics`, `prism forensics --strategy-scorecard` |
| ledger integrity before trusting a number | `prism audit-pnl` |

`prism report --json` is the aggregate surface; it does not emit the closed
position ledger, so every gate that counts closes or pools is computed from
`prism portfolio history --json`, which carries `poolAddress`, `depositedUsd`,
`realizedPnlUsd`, `realizedPnlPct` and `closedAt` per row.

Read `prism audit-pnl` first. A row whose realized PnL is gross of rent or
overhead, or whose value is NULL, must be excluded exactly the way the ledger
classifies it — an arm compared on pre-fix rows can win on accounting rather than
on strategy.

## 9. Pre-registered promotion gates

An arm is promoted only if **all** of the following hold, computed over the fixed
analysis window against Arm 1 — and **the same minimum applies to both sides**.
A 100-close treatment measured against a one-close control has no control-side
uncertainty to bootstrap; until both samples qualify, lift is reported
`inconclusive` rather than computed.

| Gate | Threshold (applies to the arm **and** to Arm 1) |
| --- | --- |
| closes | `>= 100` priced closes |
| pool breadth | `>= 20` distinct pools |
| concentration | no single pool above `25%` of that arm's closes |
| statistical | blocked (pool-clustered) bootstrap of per-close net return lift, 10,000 resamples, 95% CI **lower bound > 0** |
| robustness | lift stays positive with the single best close removed, and with the best five removed |
| integrity | `prism audit-pnl` clean on both ledgers |

Lift is the per-close net return difference in percentage points: arm realized
PnL / deposited cost per close, minus the control's same figure. Bootstrapping by
pool (not by close) is required because closes inside one pool are not
independent, and a close-level bootstrap will happily "prove" significance for a
single lucky pool.

## 10. Kill gates

- **Early stop:** at 50 closes, a lift of `<= -0.25pp` versus control stops the
  arm. The arm is reported as killed with its close count; it is not restarted
  with different values under the same name. The control must itself have 50
  priced closes for this stop to be evaluated — otherwise the arm continues and
  is reported `inconclusive`.
- **Integrity stop:** any unpriced or unclassifiable close ratio above 10% of the
  arm's closes stops the arm until the ledger is explainable.
- **Concentration stop:** from the 10th close until 100 closes, above 40% of
  closes from one pool stops the arm — the sample is one pool's story, not a
  strategy's. Below 10 closes the stop is not evaluated, because the first close
  is always 100% of one pool; that warm-up exists so the sample can develop, not
  so it can be waved through, and the 25% promotion gate still applies at 100.
- **Insufficient closes is inconclusive, never a pass.** An arm that hits the
  analysis window under 100 closes is reported `inconclusive` and may be
  re-registered for a longer window; "no result" must not become a quiet win.

## 11. Explicit exclusions

These are pre-registered as **out of scope** for the whole matrix. None of them
may be added mid-run, and none may be inferred from an arm's result:

- **No OOR-down BidAsk hold.** A below-market bid that price falls through is
  exited by the existing lower-edge / loss / timebox rules; holding a broken bid
  through the drawdown is not an arm.
- **No post-open −8% flip.** No "flip the shape after the position is −8%"
  behavior; that is a new exit policy, not a configuration of an existing one.
- **No −99.5% ultra-wide default range.** No default range so wide it is
  effectively unbounded risk; the ≤69-bin single-position ceiling and the
  configured half-width stay in force.
- **No LLM hot-path ReAct.** No model in the per-cycle ENTER/EXIT path. System
  One stays shadow/advisory and never drives `ENTER`/`EXIT`.
- **No PolyForm Shield code.** No dependency or copy under a PolyForm Shield
  license enters the tree for any arm.

## 12. Brief corrections and verification log

The brief's key names were checked against `engine/config/` at `2a6bedca`,
re-verified after Config Diet Phase 4 (#1416) retired the deprecated aliases.
Corrections, so nobody re-derives them:

| Brief | Verdict |
| --- | --- |
| `MAX_POSITION_AGE_MS=172800000` | correct name and type; `172800000` is inside the `[1h, 30d]` clamp |
| `MIN_FEE_TO_LVR_RATIO=1.2`-`1.5` | correct name; bounds `0`-`20` |
| `TOXIC_GAP_ENABLED=true` | correct name; **shadow-only**, cannot change outcomes |
| `DYNAMIC_FEE_REGIME_ENABLED=true` | correct name; gates ENTER and fires `[fee-death]` |
| `MAX_POSITIONS_PER_TOKEN=2` | correct name; bounds `0`-`50`, SOL/stablecoins exempt |
| `NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED=true` | correct name |
| `NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS=24` | correct name now (Wave A G1); bounds `0`-`168`, `0` = off; applies to filled bids still strictly below their band only (a recovered bid is never timeboxed) |
| `MARKET_SCAN_MIN_BASE_FEE_PCT=2` | **does not exist**; lane-scoped base-fee floors only |
| `MAX_REBALANCES_PER_POSITION=5` | correct name and bounds now (Wave A G5); integer `0`-`1000`, `0` = off; lifetime REBALANCE-ledger count cap, REBALANCE-only (`[max-rebalances]`), EXIT never gated |

Tier 2 registration: every key used above is already in
`docs/research/tier2-research-flags.md` with an owner and expiry, and this
document adds no new config surface — it only sequences existing keys into arms.

## 13. Open questions this matrix does not settle

- Whether the bundle's restrictiveness costs more in missed fee production than it
  saves in avoided IL. The gates in Section 9 answer "is it better"; they do not
  answer "why", which needs the single-knob follow-up.
- Whether the below-spot BidAsk shape earns on USDC-quoted pools — it is skipped
  there by design today, so Arm 3 is effectively a SOL-quoted-only arm.
- Whether a 48h backstop is the right ceiling for slow pools. The backstop exists
  for positions the economic exits cannot see (unmeasured fee source), so its
  effect is concentrated in exactly the rows with the least fee evidence.
- Any Track 2 D-knob beyond Kelly, which has no shipped key to test.

## 14. Review

Owner: `@irfandi`. Re-check against `main` before starting any arm and after every
Wave A / Track 2 merge, because an arm registered against a moved base is a
different experiment. Review cadence: quarterly, alongside the Tier 2 registry.
