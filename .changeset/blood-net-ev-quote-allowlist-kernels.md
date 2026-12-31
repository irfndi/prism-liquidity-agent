---
"prism-liquidity-agent": patch
---

Port the Wave 5 pure entry guards into the Blood integer-kernel suite: `native/blood/net_ev_kernels.blood` (micro-USD / bps net-EV verdict with the exact cross-multiplied fee/cost leg and fail-closed `unknown-ev`) and `native/blood/quote_allowlist_kernels.blood` (fail-closed quote-mint allowlist with the empty-allowlist opt-out), registered in `prism_kernels.blood` and the parity gate with generated 1:1 fixtures (`net-ev` 168 rows, `quote-allowlist` 140 rows) and integer oracles. Thin shadow-parity clients (`engine/blood-net-ev-kernels.ts`, `engine/blood-quote-allowlist-kernels.ts`) dispatch behind the opt-in worker/shadow flags and fall back to the unchanged TypeScript verdicts; the families join the soak probe and the real-binary wire contract test.
