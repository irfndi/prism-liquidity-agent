---
"prism-liquidity-agent": minor
---

feat(report): add calendar and single-position privacy-safe PnL card modes

`prism report --card` now accepts `--card-kind summary|calendar|position` (default `summary`, unchanged) and `--position <positionId>` for the single-position mode. The calendar card is a 1080×1080 UTC daily PnL grid (green/red/neutral tiles, green/red day counts, win rate, trade counts); the position card is a 1600×900 open/closed card with USD/SOL net PnL, basis, fees, rewards, hold duration, lane badge, and UTC timestamps. Both keep the existing privacy contract: no wallet/pool addresses, pubkeys, RPC URLs, keys, hostnames, or local paths, and no scripts or external resources.

feat(wallet): add read-only SPL dust inspection

`prism wallet --dust [--json] [--dust-max-usd <usd>]` reads wallet SPL balances plus open DB positions and reports core holdings (SOL, stablecoins, active LP legs), leftover tokens, dust below the USD cutoff (unpriced tokens are flagged, never valued at $0.00), closeable empty ATAs, and estimated ATA rent reclaim. It submits no transaction and never prints a private key or raw RPC URL; sweep hints are non-custodial (`prism reclaim-rent` / Jupiter).
