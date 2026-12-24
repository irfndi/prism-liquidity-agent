---
"prism-liquidity-agent": patch
---

Make the F12 market-gate fee-APR / turnover admission compares integer-exact over the shared micro-USD contract (`engine/fixed-usd.ts`): `feeAprBelowFloorMicro` (fee-APR floor and the stable-window spike guard), `turnoverBelowFloorMicro` and `turnoverAboveCeilingMicro` cross-multiply quantized micro-USD operands against integer ppm thresholds (`feeAprThresholdPpm` / `turnoverThresholdPpm`), with the absolute fee/volume floors on `usdBelowUsdThreshold`. Missing/unknown metadata keeps failing open exactly as before; ranking projections (`feeAprPct`, `volumeTurnover`, `score`) stay float because they only order pools. Adds a seeded integer-vs-float equivalence sweep (`bench/market-gate-exact.test.ts`) pinning the half-micro-USD and half-ppm bands, plus a Blood `market-gate` kernel family (1,033 fixture rows from the TS oracle, parity gate entry, overflow-free 64x64->128-bit cross-multiply) and updates the money-float audit and Blood migration docs.
