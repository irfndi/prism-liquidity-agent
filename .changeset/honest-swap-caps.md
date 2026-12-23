---
"prism-liquidity-agent": patch
---

Swap caps declare the ceiling they enforce

`MAX_SWAP_SLIPPAGE_BPS` and `MAX_SWAP_PRICE_IMPACT_BPS` advertised a maximum of
10 000 while the code hard-caps them at 50 and 100 bps (`HARD_MAX_SWAP_*` in
`engine/adapter/types-and-constants.ts`). The slippage knob was clamped silently
in the loader (`Math.min(configured, 50)` after `validatedNumber`), so
`MAX_SWAP_SLIPPAGE_BPS=300` became 50 with no diagnostic at all; the impact knob
was clamped only at the adapter.

Both now declare their hard cap as the validated maximum, so an over-cap value
produces the standard out-of-range config warning naming the applied value
instead of silently becoming it. The effective value is unchanged for every
input — the loader and the adapters already clamped to these numbers, and
`bench/config-service.test.ts` already pinned "clamps values above 50 to the
hard adapter cap".
