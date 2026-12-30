---
"prism-liquidity-agent": patch
---

Model the normal-lane take-profit target and its TP re-arm in offline replay: a normal-lane ENTER arms the single-rung `[tp-target]` ladder (`TAKE_PROFIT_ENABLED` / `TAKE_PROFIT_PCT`, projected-net floor `TAKE_PROFIT_MIN_NET_USD`), and a verified winning TP close skips the pool cooldown and arms the below-market single-sided Y re-arm bid (`TP_REARM_ENABLED`, `planTpRearm`). `TP_REARM_ENABLED` leaves `UNMODELED_REPLAY_LANES`; the closest remaining lanes (`BIDASK_FLIP_ENABLED`, `SOL_BID_RESEARCH_ENABLED`, `SUPPORT_RANGE_ENABLED`, `BONUS_STAGE_ENABLED`) now carry precise in-code reasons for the inputs replay cannot supply.
