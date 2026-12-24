---
"prism-liquidity-agent": patch
---

Add the shared USD quantization contract (`engine/fixed-usd.ts`: provider USD -> integer micro-USD, shortest-decimal exact, one half-away-from-zero rounding, explicit rounding bound) and make the F8 TVL compares integer-exact over it: pre-filter floor, candidate `2 ×` floor, hot-window depth band/share cross-multiply and market-gate TVL floor/ceiling. Provider TVL is quantized once at the ingestion boundary (`PoolState.tvlUsdMicro` / `DiscoveredPool.tvlUsdMicro`) while the float stays for display; unknown/fail-closed semantics are unchanged. Adds a seeded float-vs-integer equivalence sweep (`bench/fixed-usd.test.ts`) documenting the half-micro-USD difference band, plus a Blood `tvl-threshold` kernel family with fixtures, parity gate entry and replayed Lean laws. TypeScript stays the source of truth.
