---
"prism-liquidity-agent": patch
---

Add the `entry-band` Blood kernel family for the below-market entry-band margin contract

Port `minDipOffsetBins`, `fitsBelowMarketBand`, `guard_accepts_below_market_band` and `clamp_dip_offset_to_guard` into `native/blood/entry_band_kernels.blood` with generated fixtures (`scripts/blood/gen-entry-band-fixtures.ts`, 1,275 rows) and a `scripts/blood/parity-entry-band.ts` parity module, keeping `scripts/blood/parity.ts` under the file-size cap. The Lean entry-band laws are replayed as Blood tests, and the margin negative control turns the gate red.
