---
"prism-liquidity-agent": minor
---

Add the bid-ask operator toolkit and a ready-to-run `profiles/live-bidask.toml` profile: a flag-gated **bid-ask flip-up** lane (OOR-below token bag re-listed as an above-market bid-ask ask ladder, with fee-density, falling-knife and cooldown guards), a **bonus-stage** token-side hold when price touches daily Fib support or the 15m/1h/2h supertrend (time-boxed with an invalidation stop), a **TP re-arm** ("repo bawah") path that skips the post-TP cooldown and arms a below-market single-sided quote bid on the next ENTER, a **short-window volume** hot-window trigger (1m/5m traded volume from rolling-24h snapshot deltas), and a per-lane entry strategy shape for hot-window entries (`HOT_WINDOW_ENTRY_STRATEGY_TYPE`, default `spot`).
