---
"prism-liquidity-agent": minor
---

Add the opt-in single-block whale-to-pool dump-impact ENTER gate (`MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT`, default `0` = off). It evaluates the worse of RugCheck's single-owner and insider holder shares against the pool's base-token reserve share of supply (`p = poolTvlUsd / 2 / tokenMarketCapUsd`) and blocks when the constant-product closed form `1 − (1 + s/p)^−2` predicts a one-block price drop above the configured limit. Wired into the existing holder-cluster screen (requires `HOLDER_CLUSTER_SCREENING_ENABLED`), with DB-settable config, fail-open handling for unknown market cap / RugCheck inputs, and a pure `engine/whale-impact-gate.ts` kernel.
