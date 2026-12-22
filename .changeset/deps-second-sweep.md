---
"prism-liquidity-agent": patch
---

Second dependency sweep after the toolchain bump: move `@meteora-ag/dlmm` to
1.9.16 and the `packages/opencode-prism` plugin's `@opencode/plugin` pin to
2.6.7. The DLMM SDK's own dependency graph is unchanged in that release apart
from a wider `@solana/spl-token` range, and its Solana SDK pins (anchor 0.31.0,
web3.js 1.x) still govern the adapter, so the root Solana pins stay put.

The five remaining gaps to latest are upstream-bound, not preference:
`@solana/web3.js` 3.x and `@coral-xyz/anchor` 0.32.x because 1.9.16 still
requires 1.x and exact 0.31.0; `solid-js` 2.x because the latest
`@opentui/solid` imports Solid 1.x export names and the `solid-js/store`
subpath that 2.x removed; `oxlint` 1.99.0 because the latest `@effect/tsgo`
supports 1.97/1.98 only; and the `cloudflare` workspace's vitest 5 because
`@cloudflare/vitest-pool-workers` peers 4.1.
