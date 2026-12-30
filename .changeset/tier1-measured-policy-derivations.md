---
"prism-liquidity-agent": minor
---

Tier 1 measured policy derivations (#888 Phase 3): bounded, fail-closed helpers in `engine/config/derived-policy.ts` with explicit static fallbacks and provenance. T1-12 derives unset swap-cost assumptions from the rolling median confirmed swap shortfall in settled receipts; T1-13 derives `EXIT_IMPACT_MAX_PCT` from measured expected-hold fee capture; T1-14 scales the envelope trailing stop by measured pool volatility; T1-15 scales the active-band depth floor from the derived ticket size; T1-16 surfaces the already-wired `deriveSolReserves` provenance in `prism config show`. Legacy profiles without `prism.toml` stay byte-identical and explicit operator overrides always win.
