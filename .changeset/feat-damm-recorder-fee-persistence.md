---
"prism-liquidity-agent": minor
---

Persist Meteora DAMM v2 fee inputs from the DAMM v2 Data API in `ops/damm-recorder.ts`: an additive, backward-compatible migration adds nullable `pools.fee_rate_ppm` (published `pool_config.base_fee_pct`) and `bars.fees_usd` (measured trailing-hour `fees["1h"]`, credited only to the just-closed bar inside a bounded post-close window). Absent or malformed values stay null, so offline `ops/damm-v2-eval.ts` cohorts can score real recorded captures without fabricated fees.
