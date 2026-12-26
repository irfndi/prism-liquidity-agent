---
"prism-liquidity-agent": minor
---

Wire the opt-in normal-lane maker-unwind (`MAKER_UNWIND_ENABLED`, default `false`) into live and paper: a non-launch normal-lane position that filled out-of-range BELOW its band relists its acquired Token X as a single-sided Ask BidAsk range above the active bin (`MAKER_UNWIND_WIDTH_BINS`, default 6), holds an active window without thrashing, and forces a taker exit on timeout (`[maker-unwind-timeout]`) or the loss floor / downtrend break (`[maker-unwind-stop]`). `[position-loss-cap]`, `[tremor-exit]`, `[il-dominance]` and `[depeg]`/`[liquidity-drain]` always run before and override an active window; disabling the switch leaves behavior unchanged. Also registers `MARKET_SCAN_MIN_TOKEN_MCAP_USD` as a known config key (a positive alias wins over `MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD`) so `config.toml` and `prism config show` no longer warn on it.
