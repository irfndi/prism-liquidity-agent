---
"prism-liquidity-agent": minor
---

Two opt-in exit upgrades, both default OFF and byte-identical when unset:

- **Positive-PnL-floored trailing take-profit** (`TRAILING_TP_ACTIVATION_PCT` + `TRAILING_TP_DROP_PCT`): the trail arms once peak equity PnL reaches the activation fraction and fires only when the current equity PnL retraces the configured distance from the peak while still above the hard `+0.1%` profit floor versus the cost basis — it never mislabels a loss as a take-profit. It is wired into both the cycle exit evaluation and the 30s held-position risk watchdog, and only a mark-verified equity (`highestValueUsd` peak + current mark) may vote; unknown/stale marks never trigger or advance the peak. A misconfigured pair (`drop >= activation` or one side 0) warns and stays inert.
- **Per-position market-cap thesis-break stop** (`THESIS_BREAK_MCAP_DROP_PCT` + `THESIS_BREAK_MIN_HOLD_MIN`): exits when the pool's measured non-major-leg market cap drops at least the configured fraction below the `entry_mcap_usd` stamped at ENTER, after the minimum hold and two consecutive confirmed breaches. The entry stamp is additive migration v62 (`entry_mcap_usd REAL`, nullable) and the position upsert COALESCEs it so rebalances never wipe the original thesis anchor. Unknown/cached caps fail open.

Both knobs are hot-reloadable and DB-settable, documented in `docs/environment.md` and `.env.example`. Pure logic lives in `engine/trailing-tp.ts` and `engine/thesis-break.ts`; the mcap stamp reaches the live/paper executors from the Data API detail print, and the thesis-break breach streak is a bounded per-position runtime map pruned when the position leaves the book.
