---
"prism-liquidity-agent": minor
---

feat(gates): measure fee yield against realised bin volatility, and gate ENTERs on it (off by default).

`feeIlRatio` prices fees against the recent price DRIFT, so a pool that is violently volatile while
ending its sampling window flat reads as cheap risk — and the 2026-12-23 losses were exactly the
"strong fee/loss ratio, next leg down" class. This adds the measurement that was missing:

- `engine/fee-volatility.ts` turns the per-cycle active-bin series into a per-step return σ, scales it
  to the expected hold with random-walk √t, and prices the IL of a one-sigma adverse move through the
  engine's own IL curve plus its bin-concentration multiplier. The result is a fee-to-IL ratio over the
  hold, using MEASURED (datapi) fees only.
- `[fee-volatility]` logs that ratio for every evaluated normal-lane pool, so the calibration data the
  threshold needs starts accruing now (it does not exist in the 60-day ledger: no entry-time fee APR
  and no σ are recorded there).
- `[fee-volatility-gate]` rejects an ENTER when the ratio falls below the floor — with
  `FEE_VOLATILITY_GATE_ENABLED` **false by default**, so today's behaviour is unchanged until a floor
  is set from forward data. `FEE_VOLATILITY_MIN_RATIO` defaults to `1` (the mathematical break-even,
  explicitly not a calibrated number) and `FEE_VOLATILITY_HOLD_MS` to 1 h (the ledger's median hold is
  93.5 min).

Unknown inputs fail open: short bin history, unmeasurable σ, zero IL risk, and any non-measured fee
source. `impermanentLossFraction` and `computeConcentrationMultiplier` are now exported from
`engine/strategy-service.ts` so the screen and the existing `feeIlRatio` share one IL model.
