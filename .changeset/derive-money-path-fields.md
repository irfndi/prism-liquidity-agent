---
"prism-liquidity-agent": minor
---

feat(config): derive the four money-path fields from live state and demote their literals to clamps

Four money-path fields duplicated a decision the engine already makes from
measured state. Each is now DERIVED, and the configured value survives only as
an absolute clamp. One audit row per cycle records the inputs and the clamp that
bound each value, in the style of the capital-policy row.

- **claim cadence** — the claim interval is derived per position from
  its measured fee rate (its own realized accrual, else the pool's measured fee
  APR against this position's size) reaching the harvest-gate floor. A pool that
  accrues the floor every few minutes no longer waits on a 24h grid, and a thin
  pool no longer burns tx cost on gate rejections. The configured value is now
  the CEILING on that wait (and the fallback before any rate is measurable), plus
  a poll floor of the lesser of 60s and that ceiling. Only a MEASURED fee rate
  moves the derivation: a DexScreener, GeckoTerminal or heuristic APR is a model
  and never drives a money path.

- **ENTER minimum expected net** is one modelled round trip on the candidate
  ticket, instead of zero. The gate's expected profit is a point estimate priced
  by the same cost model, so requiring only "above zero" admitted entries whose
  whole margin sat inside the model's own error.

- **rebalance dwell** is the same break-even identity the economic-exit maturity
  uses: the time this position's own realized fee rate needs to cover one
  modelled round trip, priced over the position's own age (a completed claim
  cannot erase the holding period from the cost side). The configured interval
  is now the floor. The derived dwell applies only to a position that is IN
  range: the identity prices fees an out-of-range position is not earning, so
  OOR rebalances keep the static dwell and the OOR grace owns them. Volatility
  exits keep the static dwell too, so a derived maturity can never postpone a
  capital-protection exit.

- **SOL lamport reserves** follow the measured cost of the transactions the
  engine actually submitted: the median measured entry overhead for the entry
  reserve, and the median measured per-transaction fee (rent excluded) times the
  legs a cycle must still submit for the gas reserve. The shipped constants are
  now floors, so a priority-fee regime change raises the reserve instead of
  freezing it. Each sample is normalised to lamports at the SOL price recorded
  WITH it, and a recorded cost that carries no usable price is counted and named
  in the audit row rather than silently dropped — "no sample" and "every sample
  unpriceable" stay distinguishable.

This is a breaking config change for two knobs, and one knobs semantic shift:

- `FEE_CLAIM_INTERVAL_MS` no longer sets a fixed cadence; it CAPS how long the
  engine may wait between claims. An operator who set 24h keeps 24h as the
  maximum, but a hot pool will claim sooner. There is no setting that restores a
  fixed interval: raising the value raises the cap, and the derived wait stays
  below it whenever the accrual reaches the harvest floor sooner.
- `MIN_REBALANCE_INTERVAL_MS` is now a floor rather than the dwell itself, so a
  cold position rebalances later than before (never sooner).
- `EXPECTED_PROFIT_MIN_NET_USD` accepted only negative-to-zero values and could
  therefore loosen the gate but never tighten it. Negative values are now
  clamped to zero with a config warning and no longer loosen the gate (the
  derived round trip always binds above them); positive values up to $5 are
  accepted and RAISE the derived floor. The micro-experiment pattern of
  admitting modelled-negative entries is no longer reachable through this knob.
  A profile that still carries a negative value keeps parsing and hot-reloading —
  it is normalised, not rejected.

`SOL_MIN_ENTRY_LAMPORTS`, `SOL_GAS_RESERVE_LAMPORTS` and `FEE_CLAIM_INTERVAL_MS`
keep their config surface and their defaults; they simply stop being the
authority. Nothing new is configurable.

Paper A/B (paper mode, one config dir per arm, both arms on the same fixture
universe and the same production maths) and its caveats are reported in the
thread; the measured fields are the claim cadence and the ENTER floor, while the
rebalance dwell and the SOL reserves are inert at the shipped market-gate band
(>=100% fee APR) unless priority fees spike.
