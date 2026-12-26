---
"prism-liquidity-agent": minor
---

Fix the DLMM Pro read-only provider against the real live API: default host
`https://dlmm-pro.datapi.meteora.ag`, `page`/`page_size` pagination (the API
ignores `limit`), live field mapping (`pool_config.tick_spacing`,
`tick_current_id`, `current_price`, millisecond `created_at`,
`add_liquidity_enabled`/`remove_liquidity_enabled`/`swap_enabled`,
`pool_config.is_activated`), base-fee-derived `feePctNow` with a flat schedule
only when `has_fee_scheduler === false`, real token safety fields, and
fail-closed `is_blacklisted` rejection. Adds real captured API fixtures,
updates the paper-lane admission to the live access model, and records the API
contract plus the ADR live-promotion gate in `docs/dlmm-pro-live.md`.
