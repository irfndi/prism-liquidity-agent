---
"prism-liquidity-agent": minor
---

Add opt-in DLMM Pro Paper fast-window and launch filters (all default-off so the effective config is unchanged):

- `DLMM_PRO_PAPER_MAX_POOL_AGE_HOURS` (0 = off) rejects old pools above the ceiling and fails closed on unknown age; `DLMM_PRO_PAPER_SOL_QUOTE_ONLY` restricts admission to SOL-quoted pools (tokenY = SOL) instead of two-sided `/USDC` pairs.
- Short-window gates read the DLMM Pro API's real windowed prints: `DLMM_PRO_PAPER_MIN_VOLUME_30M_USD` (`volume["30m"]`, the shortest window the API publishes — it has no 1m/5m keys), `DLMM_PRO_PAPER_MIN_FEE_TVL_30M_PCT` and `DLMM_PRO_PAPER_MIN_FEE_TVL_1H_PCT` (`fee_tvl_ratio`), and `DLMM_PRO_PAPER_MIN_BASE_FEE_PCT` (`pool_config.base_fee_pct`). Unknown fields fail closed when armed.
- Launch detection uses fields the API does expose: `created_at` (age ceiling), `launchpad` (`DLMM_PRO_PAPER_REQUIRE_LAUNCHPAD`), and `pool_config.has_fee_scheduler` (`DLMM_PRO_PAPER_REQUIRE_FEE_SCHEDULER`). Because the API carries the scheduler flag but not its decay curve, `DLMM_PRO_PAPER_SCHEDULER_MEASURED_FEE_BASIS` opts into admitting those pools on the measured short-window fee/TVL annualized.
- `DLMM_PRO_PAPER_MAX_HOLD_HOURS` now accepts sub-hour values for DLMM Pro Paper (min 0.05) so quick launch trades can timebox in under an hour.
- The DLMM Pro observation parser now carries `volume["30m"/"1h"]`, `fee_tvl_ratio["30m"/"1h"]`, `has_fee_scheduler`/`is_fee_scheduler_active`, and `launchpad`.
