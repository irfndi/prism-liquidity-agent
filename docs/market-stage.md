# Market-stage classifier (observation only)

`engine/market-stage.ts` is a pure, deterministic, zero-IO classifier for the
global Solana market stage (Issue #574 Slice 1). It classifies a pre-fetched
snapshot into one of five stages:

`growth` | `reversal` | `crash` | `thin` | `unknown`

It has **zero trading authority**: it never gates ENTER or EXIT, never sizes,
rotates, or pauses a position, never changes a lane or config default, and
never writes state. It is not wired into the scan loop yet and has no
persistence or report/status surface in this slice. The only output is the
pure classification plus per-input known flags and reasons.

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
- Thresholds are documented default heuristics for observation only. They are
  not calibrated expectancy and carry no authority; any later posture change
  needs paper evidence and a separate slice.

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

## Non-authority boundary and next slices

This module deliberately has no consumer in the engine loop yet (Issue #574
Slice 1 is the pure classifier only). Explicitly out of scope here:

- no lane enable/disable, sizing, exit, rotation, or risk-gate change;
- no config flags or defaults;
- no cycle logging, bounded history persistence, or `status`/`report` exposure;
- no replay schema changes or formal posture law (a later slice, if any posture
  is promoted).

The classifier's exported surface is recorded in the unused-export audit's
standalone surface exclusions so it can ship ahead of its telemetry consumer;
that exclusion is expected to be removed once the wiring slice lands.

## Tests

`bench/market-stage.test.ts` covers all five stages, every boundary threshold,
crash precedence, compatibility with `assessHerding` and newest-first OHLCV
bars, missing/NaN/Infinity fail-closed behavior, deterministic reason ordering,
input immutability, and fast-check property invariants (honesty flags,
precedence, unmeasured fees, non-finite closes). Run it with:

```bash
bun run test -- bench/market-stage.test.ts
```
