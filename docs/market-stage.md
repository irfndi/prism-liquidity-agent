# Market-stage classifier, shadow telemetry and ENTER posture (Issue #574)

`engine/market-stage.ts` is a pure, deterministic, zero-IO classifier for the
global Solana market stage. It classifies a pre-fetched snapshot into one of
five stages:

`growth` | `reversal` | `crash` | `thin` | `unknown`

- **Slice 1** shipped the pure classifier (observation only).
- **Slice 2** wires it once per scan cycle as always-on shadow telemetry with
  bounded metadata history and additive `status` / `report` exposure.
- **Slice 3** adds an opt-in, default-OFF, ENTER-only posture policy
  (`MARKET_STAGE_POLICY_ENABLED=false`): crash blocks new ENTERs; thin raises
  the measured market fee-APR floor and scales ENTER size down. EXIT,
  REBALANCE, cooldowns and risk gates are never touched.

## Inputs

Callers pass already-fetched, already-measured values. Every input is optional:
missing, non-finite, or invalid values resolve to `known: false` and never
imply a stage.

| Field | Shape | Known when |
| --- | --- | --- |
| `solUsdDailySeries` | Oldest-first SOL/USD daily closes (numbers), or OHLCV bar objects with `timestampSec` + `close` (sorted ascending internally; compatible with `engine/gecko-ohlcv-service.ts` bars, which may arrive newest-first) | At least 7 finite positive closes; every entry valid; bar `timestampSec` values must be unique (duplicate timestamps fail closed to unknown) |
| `feeAltitude` | `{ measured, currentFeeTvlRatio, baselineFeeTvlRatio, sustainedLowObservations }` — aggregate measured datapi `fees24h / TVL` across the scan set vs its own trailing baseline | `measured === true`, current finite `>= 0`, baseline finite `> 0`, ratio finite |
| `herding` | The object returned by `assessHerding` from `engine/regime-gate.ts` | `known === true`, positive integer `pairCount`, finite `meanCorrelation` in `[-1, 1]` (tiny float roundoff within `1e-12` is clamped; materially out-of-range values are rejected) and `edgeDensity` in `[0, 1]` |
| `crash` | Optional `{ multiDayDrawdownPct, priceVsAtrDrawdown }` | At least one finite valid value: drawdown percent in `[0, 100]` or ATR multiple `>= 0` |

Modeled (DexScreener/GeckoTerminal base-rate) and heuristic fees are **never**
measured fee altitude: `measured` must be `true` (datapi-only), matching the
repo-wide measured-fees provenance rule.

## Classification rules and precedence

Precedence is deterministic and highest-first:
**crash > reversal > thin > growth > unknown**.

| Stage | Confirmation rule |
| --- | --- |
| `crash` | `known.crash` and (`multiDayDrawdownPct >= 15` or `priceVsAtrDrawdown >= 3`) |
| `reversal` | `known.herding` and the existing `herdingBlocksEntry` defaults (`edgeDensity >= 0.8` or `meanCorrelation >= 0.6`), **or** `known.solTrend` with the 3-day SMA at least 3% below the 7-day SMA (`up`/`down`/`flat` thresholds are `±3%`) |
| `thin` | `known.feeAltitude` and `current / baseline <= 0.5` and `sustainedLowObservations >= 2` |
| `growth` | `known.solTrend` with the 3-day SMA at least 3% above the 7-day SMA **and** `known.feeAltitude` with `current / baseline >= 1.0` |
| `unknown` | No rule confirmed, or the signals required by a rule are unavailable/non-finite |

Additional honesty details:

- A flat SOL trend with healthy fees is `unknown`, not `growth`: a stage must be
  positively confirmed.
- A low fee ratio (`<= 0.5x`) without at least two sustained observations is
  **not** `thin`; the reason line says the sustained evidence is unavailable or
  insufficient. A ratio between `0.5x` and `1.0x` is neither `thin` nor
  `healthy`.
- Unknown signals are "no opinion", not false positives: an unknown herding
  assessment never triggers `reversal`, but it also does not block `growth`
  when the uptrend and healthy fee altitude required by `growth` are confirmed.
  A missing/invalid crash input never triggers `crash`; an explicit valid crash
  breach always wins over every other stage.

## Output

```ts
interface MarketStageResult {
  readonly stage: "growth" | "reversal" | "crash" | "thin" | "unknown";
  readonly known: {
    readonly solTrend: boolean;
    readonly feeAltitude: boolean;
    readonly herding: boolean;
    readonly crash: boolean;
  };
  readonly reasons: readonly string[];
}
```

`reasons` is deterministic: index 0 is always the stage decision
(`stage=...`), followed in fixed order by `solTrend:`, `feeAltitude:`,
`herding:`, and `crash:` lines. The function never mutates its input and
returns the same output for the same input (no clocks, randomness, IO, or
environment reads).

## Slice 2 — shadow telemetry (always-on, observation only)

`engine/cycle/market-stage-telemetry.ts` runs once per scan cycle in the cycle
maintenance flow (`runScanCycle`, after wallet/SOL reconciliation and before
pool decisions; also on empty-scan cycles), using only pre-fetched inputs —
zero extra per-pool RPC and zero network reads:

- **SOL/USD daily series** — a persisted bounded UTC-day close ring
  (`market_stage_sol_daily`, max 14 days) fed by the cycle's already-measured
  SOL price (`liveCycleSolPriceUsd` or the paper measured
  `cycleSolPriceUsdForEquity`). Missing/non-positive price leaves the ring
  unchanged; the classifier resolves `known.solTrend: false` until 7 days exist.
  When fewer than 7 UTC days are present, strictly prior UTC days within the
  ring's recent 14-day window are backfilled from already-measured ledger closes
  (`positions.entry_sol_price_usd`, the latest finite positive close per day) —
  existing ring entries always win, stale closes older than the window are
  ignored, and values are never synthetic/interpolated (a fresh empty DB stays
  fail-closed `known.solTrend: false`).
- **Measured datapi aggregate fee altitude** — TVL-weighted aggregate of the
  scan set's datapi-measured fee APR (`poolFeeAprByAddress` entries with
  `measured === true`, i.e. `statsSource === "datapi"`; modeled gecko/DexScreener
  and heuristic observations never qualify) versus a bounded trailing baseline
  (`market_stage_fee_altitude`: 30 UTC days storing each day's high-water ratio
  plus the last 8 cycle observations for the sustained-low streak). Thin
  requires the current ratio `<= 0.5x` baseline for at least 2 consecutive
  observations. Missing/unmeasured aggregate stays unknown.
- **Herding** — the cross-pool `assessHerding` assessment computed once per
  cycle by `assessCycleHerding` and shared with the regime gate (the gate's
  `REGIME_HERDING_GATE_ENABLED` switch still controls whether herding blocks;
  telemetry always records the assessment).
- **Crash** — optional drawdown derived from the SOL daily ring (highest close
  to latest close, percent) when at least two daily closes exist; never
  fabricated.

Each cycle logs/audits `[market-stage] stage=... known.*=... policy=... | reasons`
(a sentinel executed `HOLD` row on `__market-stage__`, like `[capital-policy]`)
and persists a bounded stage history ring (`market_stage_history`, newest-first,
max 48 rows). Telemetry failures are fail-open and never affect trading.

Cold-start warm start: when a cycle has neither a measured scan-set fee ratio
nor a herding assessment (post-restart cycle 0 before scan hydration) and the
classifier would fall to `unknown`, the last persisted non-unknown stage (at
most 24h old) is carried over in memory with an explicit warm-start reason
instead of appending/auditing a bogus `unknown` sentinel; the next hydrated
cycle records normally.

### Forensics attribution

`prism forensics --json` includes `marketStage`: closed-position USD PnL and
win-rate broken down by the market stage stamped on each ENTER event metadata
(`rows` per stage with closes, priced closes, wins/losses, win rate, net PnL,
expectancy, profit factor; `quarantinedCloses`). Legacy/unstamped closes are
bucketed as `unknown` — never guessed. The human report adds a `MARKET STAGE
ATTRIBUTION` section rendered by Blood (`native/blood/forensics_frame.blood`).

### Status / report exposure (additive)

- `prism status --json` (and the shared harness read model used by MCP, HTTP,
  TUI, watch) gains `marketStage`: `{ stage, known, reasons, updatedAt,
  cycleId, history }` (recent history capped at 12 rows; `null` before the
  first cycle). Human `prism status` prints a `Market stage:` block with known
  flags, reasons and recent history; `--message` adds a one-line stage summary.
- `prism report --json` gains the same additive `marketStage` field; human
  report output appends the market-stage lines when present.
- Existing fields are unchanged; unknown/unmeasured stages never block anything.

## Slice 3 — paper-first ENTER posture (opt-in, default OFF)

Config keys (also documented in `docs/environment.md` and `.env.example`):

| Key | Default | Meaning |
| --- | --- | --- |
| `MARKET_STAGE_POLICY_ENABLED` | `false` | Master switch for the ENTER-only posture. OFF is byte-identical to prior behavior. |
| `MARKET_STAGE_THIN_FEE_FLOOR_MULT` | `2` | Thin-stage multiplier on the effective market entry fee-APR floor (clamped 1–10). |
| `MARKET_STAGE_THIN_SIZE_MULT` | `0.5` | Thin-stage ENTER size multiplier (clamped 0.05–1; never increases size). |

Policy mapping (`engine/market-stage-policy.ts`, pure):

- disabled / `unknown` / `growth` / `reversal` → no opinion (no size/floor change);
- `crash` → block new ENTERs (entry-only, same posture as the herding gate);
- `thin` → throttle: raise the market fee-APR floor by
  `MARKET_STAGE_THIN_FEE_FLOOR_MULT` and scale ENTER size by
  `MARKET_STAGE_THIN_SIZE_MULT`.

Runtime enforcement is in the shared ENTER tail
(`engine/cycle/live-decision-risk.ts`, all ENTER lanes and applied proposals):

- `[market-stage] stage=crash ...` — new ENTER skipped (audited ENTER rejection,
  warning memory, applied proposal handled capacity-style; never an execution
  failure). EXIT/REBALANCE are untouched.
- `[market-stage-throttle] stage=thin ... fee-floor=...` — only datapi-measured
  fee APR votes; modeled/heuristic fee APR fails open. The floor is the
  effective market floor (`MARKET_SCAN_MIN_FEE_APR`, or the major-pair floor
  when higher) times the configured multiplier. Below the raised floor the
  ENTER is skipped with an audit row.
- `[market-stage-throttle] stage=thin ... size×...` — the finalized ENTER size
  is multiplied down (clamped by existing max-ticket rules and never raised);
  the throttled size is then checked against the existing min-ticket rule, and
  a below-minimum throttled size is skipped with an audit row (never raised).
  Executed ENTER decisions carry the tag in their reasoning/audit row.

Unknown stage, unmeasured fees, and disabled policy always fail open. Hard
EXITs, risk gates, rebalances, and cooldowns are never weakened or blocked.

## Formal assets

- Lean: `market_stage_entry_action`, `market_stage_blocks_enter`,
  `market_stage_fee_floor_mult_bps`, `market_stage_size_mult_bps` in
  `native/lean/PrismFormal/Kernels.lean`, with `market_stage_*` laws/pins in
  `Laws.lean`, probe dispatch in `native/lean/Main.lean`, and TS parity vectors
  in `bench/lean-parity.test.ts`.
- TLA+: `native/tla/MarketStage.tla` (`NoNonEnterActionBlocked`,
  `CrashBlocksEnterOnly`, `DisabledNeverBlocks`, `UnknownStageNeverBlocks`,
  `GrowthReversalNeverBlocked`, `ThinStageThrottlesOnly`) with
  `MarketStageFixed.cfg` (pass) and three single-defect negative controls
  (`MarketStageExitBlockBuggy.cfg`, `MarketStageUnknownBlocksBuggy.cfg`,
  `MarketStageThinNoThrottleBuggy.cfg`), registered in
  `scripts/tla-verify.sh`.

## Tests

- `bench/market-stage.test.ts` — pure classifier: all five stages, boundary
  thresholds, crash precedence, fail-closed honesty, deterministic reasons,
  input immutability, fast-check properties.
- `bench/market-stage-policy.test.ts` — policy pure tests, config defaults and
  clamps, telemetry ring/aggregate helpers, cycle wiring + metadata persistence
  + status/report exposure, default-OFF byte-identical regression, crash
  ENTER-only block (EXIT unaffected), thin fee floor + size throttle + min
  ticket skip, unknown fail-open.
- `bench/lean-parity.test.ts` — Lean ↔ TS parity for the market-stage kernels.

```bash
bun run test -- bench/market-stage.test.ts bench/market-stage-policy.test.ts
```
