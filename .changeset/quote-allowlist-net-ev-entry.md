---
"prism-liquidity-agent": minor
---

BREAKING (default-on gate): pools whose quote leg (token Y) is not in `ALLOWED_QUOTE_MINTS` — default SOL + USDC + USDT + PYUSD + EURC — are now rejected at safety screening with an audited `[quote-allowlist]` decision. Exotic quote pools (SOL/HYPE, memecoin/SPCX, meme/meme) that previously reached the remaining safety checks no longer risk capital. Set `ALLOWED_QUOTE_MINTS=""` to disable the allowlist and restore the previous admission behavior (a startup warning names the disabled gate).

Also adds the pure unified Net-EV entry scorer (`engine/net-ev-entry.ts`) behind the opt-in `NET_EV_ENTRY_GATE_ENABLED` gate (default off for paper A/B) with `NET_EV_MIN_USD`, `NET_EV_MIN_FEE_TO_COST_RATIO` and `NET_EV_HOLD_HOURS`, failing closed (`unknown-ev`) when fees or costs are unmeasured; enabling it also turns on the measured exit probe for the normal lane and both-major pools.
