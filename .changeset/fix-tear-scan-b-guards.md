---
"prism-liquidity-agent": patch
---

Fix four engine validation/cache bugs surfaced by a Tear scan: TP-ladder configs reject negative/non-finite rungs, fractions, and invalid invalidation stops (persisted ladders normalize ascending targets and unit-bounded fractions); token-metadata cache deserialization rejects non-finite/malformed numeric fields and treats non-finite timestamps as stale; DexScreener normalized cache keys include the resolved endpoint so alternate base URLs never cross-serve pool stats; hot-window ENTER fails closed on non-finite TVL/entry size or invalid depth config.
