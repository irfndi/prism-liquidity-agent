---
"prism-liquidity-agent": minor
---

Add falling-knife hysteresis and a relative TA-exhaustion profit floor.

- **`[falling-knife-gate]` hysteresis + cooldown:** once a non-major pool trips the normal-lane drop floor (`NORMAL_LANE_FALLING_KNIFE_DROP_PCT`), it stays blocked for `FALLING_KNIFE_COOLDOWN_MS` (default 30 min) unless the known ~24h change recovers cleanly above `-(dropFloorPct - FALLING_KNIFE_HYSTERESIS_PCT)` (default −20% for the 25% floor). Fixes the SOLC/SOL 1-tick cliff where a −26.5% rejection was admitted 10 minutes later at −24.9%.
- **`TA_EXHAUSTION_MIN_NET_PCT` (default 0.01 = 1%):** the TA-exhaustion EXIT now requires projected net P&L to clear `max(TA_EXHAUSTION_MIN_NET_USD, depositedUsd × TA_EXHAUSTION_MIN_NET_PCT)`, so a $50 position must clear $0.50 instead of harvesting $0.11 micro-wins. `0` disables the relative floor; replay applies the same effective floor.
