---
"prism-liquidity-agent": patch
---

DLMM Pro live equity now counts in live portfolio value (no false daily drawdown)

- The live daily-drawdown gate compared the reconciled wallet against a
  baseline that only included classic tracked positions. Moving `$25.00` of
  wallet SOL into the first funded live DLMM Pro position
  (`dlmm-pro-live-position:*`) therefore read as a ~18.8% wallet drawdown and
  armed a false `daily_drawdown` safety pause on `v0.28.2`.
- Live DLMM Pro rows now persist the principal mark and priced pending fees
  observed by the cycle monitor (`currentValueUsd` / `unclaimedFeesUsd`), and
  the pure `dlmmProLiveOpenEquityUsd` helper values the open book: mark + fees,
  falling back to `depositedUsd` while a mark is still unknown, ignoring
  non-finite/negative figures. The live hook publishes that total on the
  runtime at the top of every cycle (before wallet reconcile and pool
  evaluation), and `resolveRedeployPortfolioValueUsd` adds it to live portfolio
  value for the drawdown, entry sizing and compound headroom.
- A funded live entry is now equity-neutral: `$133.10` wallet before,
  `$108.10` wallet + `$25` open position after, `dailyDrawdownPct = 0`, and an
  already-latched false pause auto-resolves on the next clean cycle. A genuine
  mark loss (`$25 → $5`) still produces a real ~15% drawdown and arms the
  pause. Paper mode ignores the persisted live book entirely (the DLMM Pro
  paper lane is its own virtual ledger and spends no wallet SOL).
