---
"prism-liquidity-agent": patch
---

fix(config): single-source the depeg, harvest-gate, market-gate and paper cost knobs

Stage 3 of the config sweep: the narrow partial-input seams each carried their
own literal fallback for knobs the config parser already resolves, so a caller
holding a partial config silently got a different number from the same knob.

- `DepegLiquidityConfig` used a 0.5 drain threshold and a 2-snapshot lookback
  while the parser defaults are 0.9 and 12; the four depeg numbers are now
  required, so the detector can no longer invent them.
- `HarvestGateConfig` re-defaulted its own 0.02 / 0.15 / 0.001 triple. Both
  executors now take one required `harvestGate` group resolved by the program,
  which also removes a duplicated copy of the whole live dependency shape in
  the rebalance dispatcher.
- `resolveMarketScanConfig` defaulted minimum TVL to $250k and minimum fee APR
  to 25% against parser defaults of $50k and 100%, so the gate admitted a
  different universe than the operator documented. The resolver no longer
  defaults: admission thresholds are required and the parser is the only
  authority.
- Paper close costs (`runnerSwapCostPct`, `feeCaptureHarvestCostUsd`,
  `feeCaptureConversionCostPct`, `harvestTxCostUsdEst`) are required on the
  paper executor, and the two call sites that built paper dependencies inline
  now consume the shared `paperCloseCostDepsFromConfig` wiring, so a paper
  close is priced from the operator's knobs rather than the module's defaults.

Fixtures that had encoded a cost-free or default-valued close now state the
intent explicitly: suitemates that assert attribution pin zero costs by name,
and suites that model a close use the production-like values.
